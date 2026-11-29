import { weaponCharge } from './weapon-charge';
import type { BattleAction } from './battle/battle-manager';
import type { CharacterController } from './character-controller';
import { AimController } from './aim-controller';
import type { ExplosionSystem } from './explosion-system';
import type { ProjectileManager } from './projectile-manager';
import { defaultWeapon, weaponRegistry } from './weapon-config';
import type { HitscanConfig, Point, WeaponConfig } from './weapon-config';

export interface WeaponLoadout {
  selected: string;
  ammo: Record<string, number | null>;
}

export class WeaponController {
  readonly aim = new AimController();
  private readonly loadouts = new WeakMap<CharacterController, WeaponLoadout>();
  private active?: CharacterController;
  private charging?: CharacterController;
  private pending?: { shooter: CharacterController; power: number; config: WeaponConfig; aim?: number; facing?: -1 | 1 };
  power = 0;

  get isCharging() { return this.charging !== undefined; }

  constructor(readonly projectiles: ProjectileManager,
    private readonly explosions: ExplosionSystem,
    private readonly authorize: (action: BattleAction) => boolean,
    private readonly hitscan: (shooter: CharacterController, muzzle: Point, direction: Point, config: HitscanConfig) => void,
    private readonly recoil?: (actor: CharacterController, held: WeaponConfig['held']) => void) {}

  loadout(actor: CharacterController) {
    let loadout = this.loadouts.get(actor);
    if (!loadout) {
      const ammo = Object.fromEntries([...weaponRegistry.entries()].map(([id, config]) => [id, config.ammo]));
      loadout = { selected: defaultWeapon, ammo };
      this.loadouts.set(actor, loadout);
    }
    return loadout;
  }

  get selected() { return weaponRegistry.get(this.active ? this.loadout(this.active).selected : defaultWeapon); }

  activate(actor: CharacterController | undefined) {
    this.detach();
    this.active = actor;
  }

  equip(actor: CharacterController, key: string) {
    if (actor !== this.active || !actor.canAim || this.charging || this.pending || !weaponRegistry.get(key)) return false;
    const loadout = this.loadout(actor);
    if (loadout.ammo[key] === 0 || !this.authorize({ type: 'EQUIP', weapon: key })) return false;
    loadout.selected = key;
    return true;
  }

  hold(shooter: CharacterController) {
    if (shooter !== this.active || !this.selected?.projectile || !shooter.canAim || this.charging || this.pending ||
      this.projectiles.teleportInFlight) return false;
    const loadout = this.loadout(shooter);
    if (loadout.ammo[loadout.selected] === 0) return false;
    this.charging = shooter;
    this.power = 0;
    return true;
  }

  fire(shooter: CharacterController) {
    const config = this.selected;
    if (shooter !== this.active || !config?.hitscan || !shooter.canAim || this.charging || this.pending ||
        this.projectiles.teleportInFlight) return false;
    this.pending = { shooter, config, power: 0, aim: this.aim.angle, facing: shooter.facing };
    return true;
  }

  release() {
    if (!this.charging || !this.selected) return;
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
    if (this.charging && this.selected) this.power = Math.min(1, this.power + dt / weaponCharge.seconds);
    const shot = this.pending;
    if (!shot) return;
    this.pending = undefined;
    if (shot.shooter !== active || !active.canAim) return;
    const facing = shot.facing ?? active.facing;
    const aim = shot.aim ?? this.aim.angle;
    const loadout = this.loadout(active);
    const key = loadout.selected;
    const ammo = loadout.ammo[key];
    if (ammo === 0 || this.projectiles.teleportInFlight) return;
    const authorized = shot.config.teleport
      ? this.authorize({ type: 'USE_UTILITY' })
      : this.authorize({ type: 'ATTACK', weapon: key, angle: aim, direction: facing,
        power: shot.power, boundedSettle: !!shot.config.hitscan || (shot.config.projectile.mode === 'throwable' && !shot.config.fragments) });
    if (!authorized) return;
    const { held } = shot.config;
    const { muzzle, direction } = active.weaponRay(held, aim, facing);
    const pos = active.position;
    const origin = { x: pos.x + muzzle.x, y: pos.y + muzzle.y };
    if (shot.config.hitscan) {
      this.hitscan(active, origin, direction, shot.config.hitscan);
      this.recoil?.(active, held);
    } else if (this.projectiles.launch(shot.config, active.colliderHandle, pos, origin, direction, shot.power, wind)) {
      if (ammo !== null) loadout.ammo[key] = ammo - 1;
      this.recoil?.(active, held);
    }
  }

  stats() { return { projectiles: this.projectiles.count, explosionMs: this.explosions.lastMs }; }

  reset() {
    this.projectiles.clear();
    this.explosions.lastMs = 0;
    this.activate(undefined);
  }

  detach() {
    this.cancel();
  }

  dispose() {
    this.detach();
    this.projectiles.dispose();
  }
}
