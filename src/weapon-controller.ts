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
  power = 0;

  constructor(readonly projectiles: ProjectileManager,
    private readonly authorize: (action: BattleAction) => boolean,
    private readonly launched: (config: WeaponConfig) => void,
    private readonly recoil?: (actor: CharacterController, held: WeaponConfig['held']) => void) {
  }

  get selected() { return this.config; }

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
    if (this.selected.projectile.mode !== 'hitscan' || !shooter.canAim || !this.projectiles.canLaunch || this.pending) return false;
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
    this.charging = undefined;
    this.pending = undefined;
    this.power = 0;
  }

  beforeStep(dt: number, active: CharacterController, wind: number) {
    if (this.charging) this.power = Math.min(1, this.power + dt / this.selected.chargeSeconds);
    const shot = this.pending;
    if (!shot) return;
    this.pending = undefined;
    if (shot.shooter !== active || !active.canAim || !this.projectiles.canLaunch) return;
    const facing = active.facing;
    const { projectile } = shot.config;
    const angle = shot.angle ?? this.aim.angle;
    const action: BattleAction = projectile.mode === 'hitscan'
      ? { type: 'FIRE_SHOTGUN', shotsPerTurn: projectile.shotsPerTurn }
      : { type: projectile.mode === 'teleport' ? 'THROW_TELEPORT' : 'ATTACK',
        weapon: shot.config.id, angle, direction: facing, power: shot.power };
    if (!this.authorize(action)) return;
    const { held } = shot.config;
    const { muzzle, direction } = active.weaponRay(held, angle, facing);
    const pos = active.position;
    this.projectiles.launch(shot.config, active.colliderHandle, pos,
      { x: pos.x + muzzle.x, y: pos.y + muzzle.y }, direction, shot.power, wind, facing);
    this.launched(shot.config);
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
