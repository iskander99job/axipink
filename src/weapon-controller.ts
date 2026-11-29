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

interface Burst {
  shooter: CharacterController;
  key: string;
  held: WeaponConfig['held'];
  bullet: HitscanConfig;
  spread: number;
  interval: number;
  remaining: number;
  untilNext: number;
}

export class WeaponController {
  readonly aim = new AimController();
  private readonly loadouts = new WeakMap<CharacterController, WeaponLoadout>();
  private active?: CharacterController;
  private charging?: CharacterController;
  private pending?: { shooter: CharacterController; power: number; config: WeaponConfig; aim?: number; facing?: -1 | 1 };
  private burst?: Burst;
  power = 0;

  get isFiring() { return this.burst !== undefined; }
  get isCharging() { return this.charging !== undefined; }

  constructor(readonly projectiles: ProjectileManager,
    private readonly explosions: ExplosionSystem,
    private readonly authorize: (action: BattleAction) => boolean,
    private readonly hitscan: (weapon: string, shooter: CharacterController, muzzle: Point, direction: Point, config: HitscanConfig) => void,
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
    if (actor !== this.active || !actor.canAim || this.charging || this.pending || this.burst || !weaponRegistry.get(key)) return false;
    const loadout = this.loadout(actor);
    if (loadout.ammo[key] === 0 || !this.authorize({ type: 'EQUIP', weapon: key })) return false;
    loadout.selected = key;
    return true;
  }

  hold(shooter: CharacterController) {
    const projectile = this.selected?.projectile;
    if (shooter !== this.active || !projectile || projectile.mode === 'placed' || !shooter.canAim || this.charging || this.pending || this.burst ||
      this.projectiles.teleportInFlight) return false;
    const loadout = this.loadout(shooter);
    if (loadout.ammo[loadout.selected] === 0) return false;
    this.charging = shooter;
    this.power = 0;
    return true;
  }

  fire(shooter: CharacterController) {
    const config = this.selected;
    if (shooter !== this.active || (!config?.hitscan && config?.projectile?.mode !== 'placed') || !shooter.canAim || this.charging || this.pending || this.burst ||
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
    if (this.burst) {
      this.stepBurst(this.burst, dt, active);
      return;
    }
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
    const projectile = shot.config.projectile;
    const placement = projectile?.mode === 'placed'
      ? this.projectiles.placement(active.position, facing, projectile) : undefined;
    if (projectile?.mode === 'placed' && !placement) return;
    const interval = shot.config.hitscan?.shotInterval;
    const firingSeconds = interval && shot.config.hitscan ? (shot.config.hitscan.rounds - 1) * interval : 0;
    const authorized = shot.config.teleport
      ? this.authorize({ type: 'USE_UTILITY' })
      : this.authorize({ type: 'ATTACK', weapon: key, angle: aim, direction: facing,
        power: shot.power, firingSeconds, boundedSettle: !!shot.config.hitscan || (shot.config.projectile.mode === 'throwable' && !shot.config.fragments) });
    if (!authorized) return;
    const { held, hitscan } = shot.config;
    if (hitscan && interval && firingSeconds > 0) {
      if (ammo !== null) loadout.ammo[key] = ammo - 1;
      this.burst = { shooter: active, key, held, bullet: { ...hitscan, rounds: 1 },
        spread: hitscan.spreadDegrees * Math.PI / 180, interval, remaining: hitscan.rounds, untilNext: 0 };
      this.stepBurst(this.burst, 0, active, aim, facing);
      return;
    }
    const { muzzle, direction } = active.weaponRay(held, aim, facing);
    const pos = active.position;
    const origin = { x: pos.x + muzzle.x, y: pos.y + muzzle.y };
    if (shot.config.hitscan) {
      this.hitscan(key, active, origin, direction, shot.config.hitscan);
    } else if (placement) {
      if (!this.projectiles.place(shot.config, active.colliderHandle, placement)) return;
    } else if (!this.projectiles.launch(shot.config, active.colliderHandle, pos, origin, direction, shot.power, wind)) {
      return;
    }
    if (ammo !== null) loadout.ammo[key] = ammo - 1;
    this.recoil?.(active, held);
  }

  private stepBurst(burst: Burst, dt: number, active: CharacterController, aim = this.aim.angle, facing = active.facing) {
    if (active !== burst.shooter || !active.enabled) {
      this.burst = undefined;
      return;
    }
    burst.untilNext -= dt;
    if (burst.untilNext > 1e-9) return;

    const { muzzle, direction } = active.weaponRay(burst.held, aim, facing);
    const position = active.position;
    const origin = { x: position.x + muzzle.x, y: position.y + muzzle.y };
    const angle = Math.atan2(direction.y, direction.x) + (Math.random() - 0.5) * burst.spread;
    this.hitscan(burst.key, active, origin, { x: Math.cos(angle), y: Math.sin(angle) }, burst.bullet);
    this.recoil?.(active, burst.held);
    burst.untilNext += burst.interval;
    burst.remaining--;
    if (!burst.remaining) {
      this.burst = undefined;
      this.authorize({ type: 'FINISH_ATTACK' });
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
    this.burst = undefined;
  }

  dispose() {
    this.detach();
    this.projectiles.dispose();
  }
}
