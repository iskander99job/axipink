import { launchSpeed } from './weapon-charge';
import { windAcceleration } from './battle/wind-config';
import type { EmitCue } from './presentation-cue';
import type * as Rapier from '@dimforge/rapier2d-compat';
import { characterConfig } from './character-config';
import { unitsPerMeter as scale } from './physics-units';
import { ThrowableProjectile } from './throwable-projectile';
import type { FragmentBurstConfig, Point, ProjectilePayload, WeaponConfig } from './weapon-config';
import type { ExplosionSystem } from './explosion-system';

interface Projectile {
  id: string;
  body: Rapier.RigidBody;
  collider: Rapier.Collider;
  owner?: number;
  config: ProjectilePayload;
  previous: Point;
  angle: number;
  age: number;
  lastBounce: number;
  speedBeforeStep: number;
  nextTrail: number;
  throwable?: ThrowableProjectile;
}

export interface ProjectilePose extends Point {
  id: string;
  art: string;
  angle: number;
  pivot: Point;
  width: number;
}

const capacity = 16;
const ownerGrace = 0.16;

export class ProjectileManager {
  private readonly projectiles = new Map<number, Projectile>();
  private readonly impacts = new Map<Projectile, number | undefined>();
  private readonly events: Rapier.EventQueue;
  private serial = 0;

  constructor(
    private readonly api: typeof Rapier,
    private readonly world: Rapier.World,
    private readonly explosions: ExplosionSystem,
    private readonly width: number,
    private readonly height: number,
    private readonly emit: EmitCue,
  ) {
    this.events = new api.EventQueue(true);
  }

  get count() { return this.projectiles.size; }
  ignores(collider: Rapier.Collider) { return this.projectiles.has(collider.handle); }

  private readonly hooks: Rapier.PhysicsHooks = {
    filterContactPair: (first, second) => {
      const a = this.projectiles.get(first), b = this.projectiles.get(second);
      if (a && b) return null;
      const projectile = a ?? b;
      if (projectile && projectile.age < ownerGrace && projectile.owner === (a ? second : first)) return null;
      return this.api.SolverFlags.COMPUTE_IMPULSE;
    },
    filterIntersectionPair: () => true,
  };

  launch(config: WeaponConfig, owner: number, origin: Point, muzzle: Point, direction: Point, charge: number, wind: number) {
    let reserved = 0;
    for (const entry of this.projectiles.values()) {
      reserved += Math.max(0, (entry.config.fragments?.count ?? 0) - 1);
    }
    if (this.count + reserved + Math.max(1, config.fragments?.count ?? 0) > capacity) return;
    const id = `projectile-${++this.serial}`;
    const { projectile } = config;
    const angle = Math.atan2(direction.y, direction.x);
    if (projectile.mode === 'impact') this.emit({ type: 'rocket-shot', x: muzzle.x, y: muzzle.y, angle });
    else this.emit({ type: 'grenade-throw' });
    const radius = characterConfig.radius + projectile.radius + 0.6;
    const clear = (distance: number) => {
      const x = muzzle.x - origin.x + direction.x * distance;
      const y = muzzle.y - origin.y + direction.y * distance;
      return Math.hypot(x, Math.max(0, Math.abs(y) - characterConfig.halfSegment)) >= radius;
    };
    let extra = 0;
    if (!clear(0)) {
      // Clear the shooter's vertical capsule along the launch direction.
      let lower = 0, upper = (radius + characterConfig.halfSegment) * 2;
      for (let i = 0; i < 10; i++) {
        const middle = (lower + upper) / 2;
        if (clear(middle)) upper = middle;
        else lower = middle;
      }
      extra = upper;
    }
    const movement = { x: (muzzle.x - origin.x + direction.x * extra) / scale,
      y: (muzzle.y - origin.y + direction.y * extra) / scale };
    const hit = this.world.castShape(
      { x: origin.x / scale, y: origin.y / scale }, 0, movement, new this.api.Ball(projectile.radius / scale),
      0, 1, true, this.api.QueryFilterFlags.EXCLUDE_SENSORS, undefined, undefined, undefined,
      (collider) => collider.handle !== owner && !this.ignores(collider),
    );
    if (hit && projectile.mode === 'impact') {
      const position = { x: origin.x + movement.x * hit.time_of_impact * scale,
        y: origin.y + movement.y * hit.time_of_impact * scale };
      this.explosions.detonate(id, position, config.explosion);
      if (config.fragments) this.spawnFragments(config.fragments, position);
      return;
    }
    const t = hit ? Math.max(0, hit.time_of_impact - 0.03) : 1;
    const x = origin.x / scale + movement.x * t, y = origin.y / scale + movement.y * t;
    this.createProjectile(id, config, x, y, direction, launchSpeed(charge) / scale, owner, wind);
  }

  private createProjectile(id: string, config: ProjectilePayload, x: number, y: number,
    direction: Point, speed: number, owner?: number, wind = 0) {
    const { projectile } = config;
    const angle = Math.atan2(direction.y, direction.x);
    const body = this.world.createRigidBody(this.api.RigidBodyDesc.dynamic().setTranslation(x, y)
      .setLinvel(direction.x * speed, direction.y * speed).setGravityScale(projectile.gravityScale)
      .setAngvel(projectile.orientToVelocity ? 0 : 7).setCcdEnabled(true));
    if (projectile.mode === 'throwable') {
      body.setAngularDamping(projectile.throwable.angularDamping);
    }
    try {
      const collider = this.world.createCollider(this.api.ColliderDesc.ball(projectile.radius / scale)
        .setActiveHooks(this.api.ActiveHooks.FILTER_CONTACT_PAIRS)
        .setActiveEvents(this.api.ActiveEvents.COLLISION_EVENTS)
        .setFriction(0.55).setRestitution(projectile.restitution)
        .setRestitutionCombineRule(this.api.CoefficientCombineRule.Max), body);
      if (projectile.mode === 'impact' && wind !== 0) {
        body.addForce({ x: body.mass() * windAcceleration(wind) / scale, y: 0 }, true);
      }
      const entry: Projectile = { id, body, collider, owner, config, previous: { x, y }, angle,
        age: 0, lastBounce: -Infinity, speedBeforeStep: 0, nextTrail: 0,
        throwable: projectile.mode === 'throwable' ? new ThrowableProjectile(projectile.throwable) : undefined };
      this.projectiles.set(collider.handle, entry);
      if (projectile.mode === 'impact') this.emit({ type: 'rocket-start', id });
    } catch (error) {
      this.world.removeRigidBody(body);
      throw error;
    }
  }

  step() {
    if (!this.count) { this.world.step(); return; }
    for (const projectile of this.projectiles.values()) {
      const position = projectile.body.translation();
      projectile.previous.x = position.x;
      projectile.previous.y = position.y;
      if (projectile.throwable) {
        const velocity = projectile.body.linvel();
        projectile.speedBeforeStep = Math.hypot(velocity.x, velocity.y) * scale;
      }
    }
    this.world.step(this.events, this.hooks);
  }

  resolve(dt: number) {
    this.events.drainCollisionEvents((a, b, started) => {
      if (!started) return;
      const projectile = this.projectiles.get(a) ?? this.projectiles.get(b);
      if (!projectile) return;
      const other = projectile.collider.handle === a ? b : a;
      if (!this.projectiles.has(other) && (other !== projectile.owner || projectile.age >= ownerGrace)) {
        const { mode } = projectile.config.projectile;
        if (mode === 'fragment') {
          const hit = this.world.getCollider(other);
          const parent = hit?.parent();
          if (hit && !parent?.isDynamic() && this.impacts.get(projectile) === undefined) {
            this.impacts.set(projectile, parent?.isKinematic() ? other : undefined);
          }
        } else if (mode === 'impact') {
          this.impacts.set(projectile, undefined);
        } else {
          projectile.throwable?.onContact(projectile.body);
          if (projectile.speedBeforeStep > 26 && projectile.age - projectile.lastBounce >= 0.12) {
            projectile.lastBounce = projectile.age;
            this.emit({ type: 'grenade-bounce' });
          }
        }
      }
    });
    let bursts: { config: FragmentBurstConfig; position: Point }[] | undefined;
    for (const entry of this.projectiles.values()) {
      entry.age += dt;
      const position = entry.body.translation();
      const x = position.x * scale, y = position.y * scale;
      const { mode, lifetime } = entry.config.projectile;
      const expired = entry.age >= lifetime;
      const outside = x < -220 || x > this.width + 220 || y > this.height + 220 || y < -600;
      const detonate = this.impacts.has(entry) || (entry.throwable &&
        (expired || entry.throwable.shouldDetonate(dt, this.world, entry.body, entry.collider)));
      if (detonate || expired || (mode !== 'throwable' && outside)) {
        this.remove(entry);
        if (detonate) {
          const position = { x, y };
          this.explosions.detonate(entry.id, position, entry.config.explosion, this.impacts.get(entry));
          if (entry.config.fragments) (bursts ??= []).push({ config: entry.config.fragments, position });
        }
      } else if (mode === 'impact' && (entry.age >= entry.nextTrail ||
        Math.hypot(x - entry.previous.x * scale, y - entry.previous.y * scale) >= 6)) {
        entry.nextTrail = entry.age + 0.038;
        this.emit({ type: 'rocket-trail', x: entry.previous.x * scale, y: entry.previous.y * scale });
      }
    }
    this.impacts.clear();
    // Register children after resolving this step, so their age and contacts start together.
    if (bursts) for (const { config, position } of bursts) this.spawnFragments(config, position);
  }

  private spawnFragments(config: FragmentBurstConfig, origin: Point) {
    const halfAngle = config.halfAngleDegrees * Math.PI / 180;
    const offset = config.projectile.radius + 1;
    for (let i = 0; i < config.count; i++) {
      const spread = config.count > 1 ? 2 * i / (config.count - 1) - 1 : 0;
      const angle = -Math.PI / 2 + halfAngle * spread;
      const direction = { x: Math.cos(angle), y: Math.sin(angle) };
      this.createProjectile(`projectile-${++this.serial}`, config,
        (origin.x + direction.x * offset) / scale, (origin.y + direction.y * offset) / scale,
        direction, config.speed / scale);
    }
  }

  resetInterpolation() {
    for (const entry of this.projectiles.values()) entry.previous = entry.body.translation();
  }

  *poses(alpha: number): Iterable<ProjectilePose> {
    for (const entry of this.projectiles.values()) {
      const position = entry.body.translation();
      if (entry.config.projectile.orientToVelocity) {
        const velocity = entry.body.linvel();
        if (velocity.x || velocity.y) entry.angle = Math.atan2(velocity.y, velocity.x);
      } else {
        entry.angle = entry.body.rotation();
      }
      yield { id: entry.id, art: entry.config.projectile.art,
        x: (entry.previous.x + (position.x - entry.previous.x) * alpha) * scale,
        y: (entry.previous.y + (position.y - entry.previous.y) * alpha) * scale, angle: entry.angle,
        pivot: entry.config.projectile.pivot, width: entry.config.projectile.width };
    }
  }

  private remove(entry: Projectile) {
    this.projectiles.delete(entry.collider.handle);
    if (entry.config.projectile.mode === 'impact') this.emit({ type: 'rocket-stop', id: entry.id });
    this.world.removeRigidBody(entry.body);
  }

  clear() {
    for (const entry of this.projectiles.values()) this.remove(entry);
    this.impacts.clear();
    this.events.clear();
  }

  dispose() {
    this.clear();
    this.events.free();
  }
}
