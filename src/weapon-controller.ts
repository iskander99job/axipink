import type { BattleAction } from './battle/battle-manager';
import type { CharacterController } from './character-controller';
import { AimController, initialAimAngle } from './aim-controller';
import type { ProjectileManager } from './projectile-manager';
import { defaultWeapon, weaponAt } from './weapon-config';
import type { WeaponConfig, WeaponId } from './weapon-config';

export class WeaponController {
  readonly aim = new AimController();
  private config = weaponAt(defaultWeapon);
  private charging?: CharacterController;
  private pending?: { shooter: CharacterController; power: number; config: WeaponConfig; angle?: number };
  private automatic?: { remaining: number; untilShot: number; amplitudes: number[] };
  power = 0;

  constructor(readonly projectiles: ProjectileManager,
    private readonly authorize: (action: BattleAction) => boolean,
    private readonly launched: (config: WeaponConfig) => void,
    private readonly recoil?: (actor: CharacterController, held: WeaponConfig['held']) => void) {
  }

  get selected() { return this.config; }

  get automaticActive() { return this.automatic !== undefined; }

  get automaticSecondsRemaining() {
    const { projectile } = this.selected;
    if (!this.automatic || projectile.mode !== 'hitscan' || !projectile.automatic) return undefined;
    return this.automatic.untilShot + (this.automatic.remaining - 1) * projectile.automatic.interval;
  }

  get aimOffset() {
    const { projectile } = this.selected;
    if (!this.automatic || projectile.mode !== 'hitscan' || !projectile.automatic) return 0;
    const { duration, oscillationSeconds } = projectile.automatic;
    const elapsed = duration - (this.automaticSecondsRemaining ?? duration);
    if (elapsed <= 0 || elapsed >= duration) return 0;
    const index = Math.floor(elapsed / oscillationSeconds);
    const start = index * oscillationSeconds;
    const length = Math.min(oscillationSeconds, duration - start);
    const progress = (elapsed - start) / length;
    // Each lobe starts and ends at zero with zero angular velocity.
    const envelope = (1 - Math.cos(progress * 2 * Math.PI)) / 2;
    return (index % 2 === 0 ? 1 : -1) * this.automatic.amplitudes[index] * envelope;
  }

  get attackPending() { return this.pending !== undefined; }

  select(id: WeaponId, level?: number) {
    this.detach();
    this.config = weaponAt(id, level);
    this.aim.setRange(this.config.held.minAimAngle, this.config.held.maxAimAngle);
  }

  hold(shooter: CharacterController) {
    if (this.selected.projectile.mode === 'hitscan' || !shooter.canAim || !this.projectiles.canLaunch || this.charging || this.pending) return false;
    this.charging = shooter;
    this.power = 0;
    return true;
  }

  fire(shooter: CharacterController) {
    if (this.selected.projectile.mode !== 'hitscan' || this.automatic || !shooter.canAim || !this.projectiles.canLaunch || this.pending) return false;
    this.pending = { shooter, config: this.selected, power: 0, angle: this.aim.angle };
    return true;
  }

  release() {
    if (!this.charging) return;
    this.pending = { shooter: this.charging, config: this.selected, power: this.power };
    this.charging = undefined;
    this.power = 0;
  }

  cancelCharge() {
    this.charging = undefined;
    if (this.pending?.config.projectile.mode !== 'hitscan') this.pending = undefined;
    this.power = 0;
  }

  cancel() {
    this.automatic = undefined;
    this.charging = undefined;
    this.pending = undefined;
    this.power = 0;
  }

  beforeStep(dt: number, active: CharacterController, wind: number) {
    if (this.automatic) {
      this.automatic.untilShot -= dt;
      this.fireAutomatic(active, wind);
      return;
    }
    if (this.charging) this.power = Math.min(1, this.power + dt / this.selected.chargeSeconds);
    const shot = this.pending;
    if (!shot) return;
    this.pending = undefined;
    if (shot.shooter !== active || !active.canAim || !this.projectiles.canLaunch) return;
    const facing = active.facing;
    const { projectile } = shot.config;
    if (projectile.mode === 'hitscan' && projectile.automatic) {
      if (!this.authorize({ type: 'START_UZI' })) return;
      const { duration, oscillationSeconds, recoilMin, recoilMax } = projectile.automatic;
      const amplitudes = Array.from({ length: Math.ceil(duration / oscillationSeconds) },
        () => recoilMin + Math.random() * (recoilMax - recoilMin));
      this.automatic = { remaining: projectile.shotsPerTurn, untilShot: 0, amplitudes };
      this.fireAutomatic(active, wind, shot.angle);
      return;
    }
    const angle = shot.angle ?? this.aim.angle;
    const action: BattleAction = projectile.mode === 'hitscan'
      ? { type: 'FIRE_SHOTGUN', shotsPerTurn: projectile.shotsPerTurn }
      : { type: projectile.mode === 'teleport' ? 'THROW_TELEPORT' : 'ATTACK',
        weapon: shot.config.id, angle, direction: facing, power: shot.power };
    if (!this.authorize(action)) return;
    this.launch(shot.config, active, angle, shot.power, wind);
  }

  private fireAutomatic(active: CharacterController, wind: number, initialAngle?: number) {
    const burst = this.automatic;
    const { projectile, held } = this.selected;
    if (!burst || projectile.mode !== 'hitscan' || !projectile.automatic || burst.untilShot > 1e-9) return;
    const angle = Math.max(held.minAimAngle * Math.PI / 180,
      Math.min(held.maxAimAngle * Math.PI / 180, (initialAngle ?? this.aim.angle) + this.aimOffset));
    burst.remaining--;
    if (burst.remaining === 0) {
      this.automatic = undefined;
      if (!this.authorize({ type: 'FINISH_UZI' })) return;
    } else {
      burst.untilShot += projectile.automatic.interval;
    }
    this.launch(this.selected, active, angle, 0, wind);
  }

  private launch(config: WeaponConfig, active: CharacterController, angle: number, power: number, wind: number) {
    const { held, projectile } = config;
    const facing = active.facing;
    const { muzzle, direction } = active.weaponRay(held, angle, facing);
    const pos = active.position;
    this.projectiles.launch(config, active.colliderHandle, pos,
      { x: pos.x + muzzle.x, y: pos.y + muzzle.y }, direction, power, wind, facing);
    this.launched(config);
    if (projectile.mode === 'impact' || projectile.mode === 'hitscan') this.recoil?.(active, held);
  }

  reset() {
    this.projectiles.clear();
    this.select(defaultWeapon);
    this.aim.setAngle(initialAimAngle);
  }

  detach() {
    this.cancel();
  }

  dispose() {
    this.detach();
    this.projectiles.dispose();
  }
}
