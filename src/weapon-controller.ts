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
  private pending?: { shooter: CharacterController; power: number; config: WeaponConfig };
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
    if (!shooter.canAim || !this.projectiles.canLaunch || this.charging || this.pending) return false;
    this.charging = shooter;
    this.power = 0;
    return true;
  }

  release() {
    if (!this.charging) return;
    this.pending = { shooter: this.charging, config: this.selected, power: this.power };
    this.charging = undefined;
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
    const type = shot.config.projectile.mode === 'teleport' ? 'THROW_TELEPORT' : 'ATTACK';
    if (!this.authorize({ type, weapon: shot.config.id, angle: this.aim.angle, direction: facing, power: shot.power })) return;
    const { held } = shot.config;
    const { muzzle, direction } = active.weaponRay(held, this.aim.angle, facing);
    const pos = active.position;
    this.projectiles.launch(shot.config, active.colliderHandle, pos,
      { x: pos.x + muzzle.x, y: pos.y + muzzle.y }, direction, shot.power, wind, facing);
    this.launched(shot.config);
    if (shot.config.projectile.mode === 'impact') this.recoil?.(active, held);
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
