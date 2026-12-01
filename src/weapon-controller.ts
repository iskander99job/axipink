import type { BattleAction } from './battle/battle-manager';
import type { CharacterController } from './character-controller';
import { AimController } from './aim-controller';
import type { ExplosionSystem } from './explosion-system';
import type { ProjectileManager } from './projectile-manager';
import { weapons } from './weapon-config';
import type { WeaponConfig } from './weapon-config';

const defaultWeapon = 'bazooka';

export class WeaponController {
  readonly aim = new AimController();
  private key = '';
  private charging?: { shooter: CharacterController; fireAtFullCharge: boolean };
  private pending?: { shooter: CharacterController; power: number; config: WeaponConfig };
  power = 0;

  constructor(readonly projectiles: ProjectileManager,
    private readonly explosions: ExplosionSystem,
    private readonly authorize: (action: BattleAction) => boolean,
    private readonly recoil?: (actor: CharacterController, held: WeaponConfig['held']) => void) {
    this.select(defaultWeapon);
  }

  get selected() { return Object.hasOwn(weapons, this.key) ? weapons[this.key] : undefined; }

  checkpointState(slotOf: (actor: CharacterController) => number) {
    return {
      available: [defaultWeapon], ammo: null, equipped: this.key, angle: this.aim.angle, power: this.power,
      chargingSlot: this.charging ? slotOf(this.charging.shooter) : null,
      pendingShot: this.pending ? { slot: slotOf(this.pending.shooter), power: this.pending.power } : null,
    };
  }

  select(key: string) {
    this.detach();
    if (key === this.key) return;
    this.key = key;
  }

  hold(shooter: CharacterController, fireAtFullCharge = true) {
    if (!this.selected || !shooter.canAim || this.charging || this.pending) return false;
    this.charging = { shooter, fireAtFullCharge };
    this.power = 0;
    return true;
  }

  release() {
    if (!this.charging || !this.selected) return;
    this.pending = { shooter: this.charging.shooter, config: this.selected, power: this.power };
    this.charging = undefined;
    this.power = 0;
  }

  cancel() {
    this.charging = undefined;
    this.pending = undefined;
    this.power = 0;
  }

  beforeStep(dt: number, active: CharacterController, wind: number) {
    if (this.charging && this.selected) {
      this.power = Math.min(1, this.power + dt / this.selected.chargeSeconds);
      // Allow for rounding when the charge duration lands exactly on a simulation step.
      if (this.charging.fireAtFullCharge && this.power >= 1 - 1e-12) {
        this.power = 1;
        this.release();
      }
    }
    const shot = this.pending;
    if (!shot) return;
    this.pending = undefined;
    if (shot.shooter !== active || !active.canAim) return;
    const facing = active.facing;
    if (!this.authorize({ type: 'ATTACK', weapon: this.key, angle: this.aim.angle, direction: facing, power: shot.power })) return;
    const { held } = shot.config;
    const { muzzle, direction } = active.weaponRay(held, this.aim.angle, facing);
    const pos = active.position;
    this.projectiles.launch(shot.config, active.colliderHandle, pos,
      { x: pos.x + muzzle.x, y: pos.y + muzzle.y }, direction, shot.power, wind);
    this.recoil?.(active, held);
  }

  stats() { return { projectiles: this.projectiles.count, explosionMs: this.explosions.lastMs }; }

  reset() {
    this.projectiles.clear();
    this.explosions.lastMs = 0;
    this.select(defaultWeapon);
  }

  detach() {
    this.cancel();
  }

  dispose() {
    this.detach();
    this.projectiles.dispose();
  }
}
