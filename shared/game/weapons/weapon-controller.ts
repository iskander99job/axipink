import type { BattleAction } from '../battle/battle-manager';
import type { CharacterController } from '../character/character-controller';
import { AimController, initialAimAngle } from './aim-controller';
import type { ProjectileManager } from './projectile-manager';
import { defaultWeapon, weaponAt } from './weapon-config';
import type { WeaponConfig } from './weapon-config';
import type { WeaponId } from './weapon-types';

export class WeaponController {
  readonly aim = new AimController();
  private config = weaponAt(defaultWeapon);
  private charging?: CharacterController;
  private pending?: { shooter: CharacterController; power: number; config: WeaponConfig; angle?: number };
  private automatic?: { remaining: number; untilShot: number; aimOffset: number; nextAimOffset: number };
  power = 0;

  constructor(readonly projectiles: ProjectileManager,
    private readonly authorize: (action: BattleAction) => boolean,
    private readonly launched: (config: WeaponConfig) => void,
    private readonly recoil?: (actor: CharacterController, held: WeaponConfig['held']) => void) {
  }

  get selected() { return this.config; }

  get chargeDuration() { return this.charging ? this.config.chargeSeconds : 0; }

  get automaticActive() { return this.automatic !== undefined; }

  get automaticSecondsRemaining() {
    const { projectile } = this.selected;
    if (!this.automatic || projectile.mode !== 'hitscan' || !projectile.automatic) return undefined;
    return this.automatic.untilShot + (this.automatic.remaining - 1) * projectile.automatic.interval;
  }

  get firingAngle() {
    const burst = this.automatic;
    if (!burst) return this.aim.angle;
    const { projectile } = this.selected;
    if (projectile.mode !== 'hitscan' || !projectile.automatic) return this.aim.angle;
    const progress = Math.max(0, Math.min(1, 1 - burst.untilShot / projectile.automatic.interval));
    const eased = progress * progress * (3 - 2 * progress);
    const offset = burst.aimOffset + (burst.nextAimOffset - burst.aimOffset) * eased;
    return this.aim.clampAngle(this.aim.angle + offset);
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
    if (this.charging) {
      this.power = Math.min(1, this.power + dt / this.selected.chargeSeconds);
      if (this.selected.id === 'bazooka' && this.power === 1) this.release();
    }
    const shot = this.pending;
    if (!shot) return;
    this.pending = undefined;
    if (shot.shooter !== active || !active.canAim || !this.projectiles.canLaunch) return;
    const facing = active.facing;
    const { projectile } = shot.config;
    if (projectile.mode === 'hitscan' && projectile.automatic) {
      if (!this.authorize({ type: 'START_AUTOMATIC' })) return;
      this.automatic = { remaining: projectile.shotsPerTurn, untilShot: 0, aimOffset: 0, nextAimOffset: 0 };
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
    const { projectile } = this.selected;
    if (!burst || projectile.mode !== 'hitscan' || !projectile.automatic || burst.untilShot > 1e-9) return;
    const firingAngle = this.aim.clampAngle((initialAngle ?? this.aim.angle) + burst.nextAimOffset);
    burst.aimOffset = burst.nextAimOffset;
    burst.remaining--;
    if (burst.remaining === 0) {
      this.automatic = undefined;
      if (!this.authorize({ type: 'FINISH_AUTOMATIC' })) return;
    } else {
      const { interval, minAimRecoil, maxAimRecoil } = projectile.automatic;
      burst.untilShot += interval;
      // Alternate the direction of each peak and ease back to the player's aim for the last shot.
      const direction = burst.aimOffset === 0 ? (Math.random() < 0.5 ? -1 : 1) : -Math.sign(burst.aimOffset);
      burst.nextAimOffset = burst.remaining === 1 ? 0
        : direction * (minAimRecoil + Math.random() * (maxAimRecoil - minAimRecoil));
    }
    this.launch(this.selected, active, firingAngle, 0, wind);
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
