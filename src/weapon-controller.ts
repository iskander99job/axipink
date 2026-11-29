import { weaponCharge } from './weapon-charge';
import type { BattleAction } from './battle/battle-manager';
import type { CharacterController } from './character-controller';
import { AimController } from './aim-controller';
import type { ExplosionSystem } from './explosion-system';
import type { ProjectileManager } from './projectile-manager';
import { defaultWeapon, toolAim, weaponRegistry } from './weapon-config';
import type { HitscanConfig, Point, TerrainToolConfig, WeaponConfig } from './weapon-config';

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

export interface TerrainToolRun {
  shooter: CharacterController;
  config: TerrainToolConfig;
  angle: number;
  direction: Point;
  elapsed: number;
  cutFront?: Point;
  cutEnd?: Point;
  nextHit: Map<CharacterController, number>;
}

function toolDirection(angle: number, facing: -1 | 1): Point {
  return { x: facing * Math.cos(angle), y: -Math.sin(angle) };
}

interface PendingShot {
  shooter: CharacterController;
  power: number;
  config: WeaponConfig;
  aim?: number;
  facing?: -1 | 1;
  onExecuted?: (executed: boolean) => void;
}

export class WeaponController {
  readonly aim = new AimController();
  private readonly loadouts = new WeakMap<CharacterController, WeaponLoadout>();
  private active?: CharacterController;
  private charging?: CharacterController;
  private pending?: PendingShot;
  private burst?: Burst;
  private tool?: TerrainToolRun;
  power = 0;

  get isFiring() { return this.burst !== undefined || this.tool !== undefined; }
  get toolPose() {
    return this.tool && { angle: this.tool.angle, elapsed: this.tool.elapsed };
  }
  drives(actor: CharacterController) { return this.tool?.shooter === actor; }
  get isCharging() { return this.charging !== undefined; }

  constructor(readonly projectiles: ProjectileManager,
    private readonly explosions: ExplosionSystem,
    private readonly authorize: (action: BattleAction) => boolean,
    private readonly hitscan: (weapon: string, shooter: CharacterController, muzzle: Point, direction: Point, config: HitscanConfig) => void,
    private readonly hasToolContact: (origin: Point, direction: Point, config: TerrainToolConfig) => boolean,
    private readonly driveTool: (tool: TerrainToolRun, dt: number) => boolean,
    private readonly closeToolCut: (tool: TerrainToolRun) => void,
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
    if (actor !== this.active || !actor.canAim || this.charging || this.pending || this.isFiring || !weaponRegistry.get(key)) return false;
    const loadout = this.loadout(actor);
    if (loadout.ammo[key] === 0 || !this.authorize({ type: 'EQUIP', weapon: key })) return false;
    loadout.selected = key;
    return true;
  }

  hold(shooter: CharacterController) {
    const projectile = this.selected?.projectile;
    if (shooter !== this.active || !projectile || projectile.mode === 'placed' || !shooter.canAim || this.charging || this.pending || this.isFiring ||
      this.projectiles.teleportInFlight) return false;
    const loadout = this.loadout(shooter);
    if (loadout.ammo[loadout.selected] === 0) return false;
    this.charging = shooter;
    this.power = 0;
    return true;
  }

  fire(shooter: CharacterController, onExecuted?: PendingShot['onExecuted']) {
    if (shooter !== this.active) return false;
    if (this.tool?.shooter === shooter) return this.stopTool();
    const config = this.selected;
    if ((!config?.tool && !config?.hitscan && config?.projectile?.mode !== 'placed') || !shooter.canAim || this.charging || this.pending || this.burst ||
        this.projectiles.teleportInFlight) return false;
    if (config.tool && (!shooter.onGround || !shooter.canDriveTerrainTool ||
        !this.hasToolContact(shooter.position, toolDirection(toolAim(config.tool, this.aim.angle), shooter.facing), config.tool))) return false;
    this.pending = { shooter, config, power: 0, aim: this.aim.angle, facing: shooter.facing, onExecuted };
    return true;
  }

  release(onExecuted?: PendingShot['onExecuted']) {
    if (!this.charging || !this.selected) return false;
    this.pending = { shooter: this.charging, config: this.selected, power: this.power, onExecuted };
    this.charging = undefined;
    this.power = 0;
    return true;
  }

  cancel() {
    this.charging = undefined;
    const pending = this.pending;
    this.pending = undefined;
    this.power = 0;
    pending?.onExecuted?.(false);
  }

  stopTool(finish = true) {
    const tool = this.tool;
    if (!tool) return false;
    this.tool = undefined;
    this.closeToolCut(tool);
    if (finish) this.authorize({ type: 'FINISH_ATTACK' });
    return true;
  }

  beforeStep(dt: number, active: CharacterController, wind: number) {
    if (this.tool) {
      this.stepTool(this.tool, dt, active);
      return;
    }
    if (this.burst) {
      this.stepBurst(this.burst, dt, active);
      return;
    }
    if (this.charging && this.selected) this.power = Math.min(1, this.power + dt / weaponCharge.seconds);
    const shot = this.pending;
    if (!shot) return;
    this.pending = undefined;
    const executed = this.execute(shot, dt, active, wind);
    shot.onExecuted?.(executed);
  }

  private execute(shot: PendingShot, dt: number, active: CharacterController, wind: number) {
    if (shot.shooter !== active || !active.canAim) return false;
    const facing = shot.facing ?? active.facing;
    const rawAim = shot.aim ?? this.aim.angle;
    const aim = shot.config.tool ? toolAim(shot.config.tool, rawAim) : rawAim;
    const loadout = this.loadout(active);
    const key = loadout.selected;
    const ammo = loadout.ammo[key];
    if (ammo === 0 || this.projectiles.teleportInFlight) return false;
    const tool = shot.config.tool;
    const heading = toolDirection(aim, facing);
    if (tool && (!active.onGround || !active.canDriveTerrainTool ||
        !this.hasToolContact(active.position, heading, tool))) return false;
    if (shot.config.projectile && !this.projectiles.canLaunch(shot.config)) return false;
    let toolRun: TerrainToolRun | undefined;
    if (tool) {
      // Check permission before changing terrain. A failed first step must
      // leave the attack available for the next candidate.
      if (!this.authorize({ type: 'CHARGE' })) return false;
      toolRun = { shooter: active, config: tool, angle: aim,
        direction: heading, elapsed: 0, nextHit: new Map() };
      if (!this.driveTool(toolRun, dt)) return false;
      toolRun.elapsed = dt;
    }
    const projectile = shot.config.projectile;
    const placement = projectile?.mode === 'placed'
      ? this.projectiles.placement(active.position, projectile) : undefined;
    if (projectile?.mode === 'placed' && !placement) return false;
    const interval = shot.config.hitscan?.shotInterval;
    const firingSeconds = interval && shot.config.hitscan ? (shot.config.hitscan.rounds - 1) * interval : 0;
    const authorized = shot.config.teleport
      ? this.authorize({ type: 'USE_UTILITY' })
      : this.authorize({ type: 'ATTACK', weapon: key, angle: aim, direction: facing,
        power: shot.power, firingSeconds: tool?.maxSeconds ?? firingSeconds, continuous: !!shot.config.tool,
        boundedSettle: !!(shot.config.tool || shot.config.hitscan || (projectile?.mode === 'throwable' && !shot.config.fragments)) });
    if (!authorized) return false;
    const { held, hitscan } = shot.config;
    if (toolRun) {
      if (ammo !== null) loadout.ammo[key] = ammo - 1;
      this.tool = toolRun;
      return true;
    }
    if (hitscan && interval && firingSeconds > 0) {
      if (ammo !== null) loadout.ammo[key] = ammo - 1;
      this.burst = { shooter: active, key, held, bullet: { ...hitscan, rounds: 1 },
        spread: hitscan.spreadDegrees * Math.PI / 180, interval, remaining: hitscan.rounds, untilNext: 0 };
      this.stepBurst(this.burst, 0, active, aim, facing);
      return true;
    }
    const { muzzle, direction } = active.weaponRay(held, aim, facing);
    const pos = active.position;
    const origin = { x: pos.x + muzzle.x, y: pos.y + muzzle.y };
    if (shot.config.hitscan) {
      this.hitscan(key, active, origin, direction, shot.config.hitscan);
    } else if (shot.config.projectile) {
      const launched = placement
        ? this.projectiles.place(shot.config, active.colliderHandle, placement)
        : this.projectiles.launch(shot.config, active.colliderHandle, pos, origin, direction, shot.power, wind);
      if (!launched) return false;
    } else {
      return false;
    }
    if (ammo !== null) loadout.ammo[key] = ammo - 1;
    this.recoil?.(active, held);
    return true;
  }

  finishExpiredTool() {
    if (this.tool && this.tool.elapsed + 1e-9 >= this.tool.config.maxSeconds) this.stopTool();
  }

  private stepTool(tool: TerrainToolRun, dt: number, active: CharacterController) {
    if (active !== tool.shooter || !active.enabled || !this.driveTool(tool, dt)) {
      this.stopTool();
      return;
    }
    tool.elapsed += dt;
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
    this.tool = undefined;
  }

  dispose() {
    this.detach();
    this.projectiles.dispose();
  }
}
