import { launchSpeed } from './weapon-charge';
import { windAcceleration } from './battle/wind-config';
import type { EmitCue } from './presentation-cue';
import type * as Rapier from '@dimforge/rapier2d-compat';
import { characterConfig } from './character-config';
import { fighterGroup, unitsPerMeter as scale } from './physics-units';
import { ThrowableProjectile } from './throwable-projectile';
import type { FragmentBurstConfig, Point, ProjectilePayload, ProjectileWeaponConfig } from './weapon-config';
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
  velocityBeforeStep?: Point;
  nextTrail: number;
  throwable?: ThrowableProjectile;
}

export interface ProjectilePose extends Point {
  id: string;
  art: string;
  angle: number;
  pivot: Point;
  width: number;
  throwable?: boolean;
  fuse?: number;
}

const capacity = 16;
const ownerGrace = 0.16;
const throwableCollisionGroups = (0xffff << 16) | (0xffff & ~fighterGroup);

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
    private readonly teleport: (owner: number, position: Point) => void,
  ) {
    this.events = new api.EventQueue(true);
  }

  get count() { return this.projectiles.size; }
  get teleportInFlight() {
    for (const { config } of this.projectiles.values()) if (config.teleport) return true;
    return false;
  }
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

  placement(origin: Point, facing: number, config: Extract<ProjectilePayload['projectile'], { mode: 'placed' }>) {
    const { radius, offset } = config;
    const y = origin.y + characterConfig.halfSegment + characterConfig.radius - radius - 1;
    const start = { x: origin.x / scale, y: origin.y / scale };
    const shape = new this.api.Ball(radius / scale);
    const flags = this.api.QueryFilterFlags.ONLY_FIXED | this.api.QueryFilterFlags.EXCLUDE_SENSORS;
    for (const direction of [facing, 0, -facing]) {
      const x = Math.max(radius, Math.min(this.width - radius, origin.x + direction * offset));
      const movement = { x: x / scale - start.x, y: y / scale - start.y };
      const wall = this.world.castShape(start, 0, movement, shape, 0, 1, true, flags);
      const t = wall ? Math.max(0, wall.time_of_impact - 0.03) : 1;
      const near = { x: start.x + movement.x * t, y: start.y + movement.y * t };
      const ground = this.world.castShape(near, 0, { x: 0, y: 1 }, shape, 0.25 / scale,
        (characterConfig.stepHeight + radius) / scale, true, flags);
      if (ground && ground.normal1.y < 0) {
        return { x: near.x * scale, y: (near.y + ground.time_of_impact) * scale, normalY: ground.normal1.y };
      }
    }
  }

  place(config: ProjectileWeaponConfig, owner: number, position: Point) {
    if (config.projectile.mode !== 'placed' || !this.hasCapacity(config)) return false;
    this.createProjectile(`projectile-${++this.serial}`, config, position.x / scale, position.y / scale,
      { x: 1, y: 0 }, 0, owner);
    return true;
  }

  private hasCapacity(config: ProjectileWeaponConfig) {
    let reserved = 0;
    for (const entry of this.projectiles.values()) {
      reserved += Math.max(0, (entry.config.fragments?.count ?? 0) - 1);
    }
    return this.count + reserved + Math.max(1, config.fragments?.count ?? 0) <= capacity;
  }

  launch(config: ProjectileWeaponConfig, owner: number, origin: Point, muzzle: Point, direction: Point, charge: number, wind: number) {
    if (!this.hasCapacity(config)) return false;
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
    if (projectile.mode === 'impact' && !clear(0)) {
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
      0, 1, true, this.api.QueryFilterFlags.EXCLUDE_SENSORS,
      projectile.mode === 'throwable' ? throwableCollisionGroups : undefined, undefined, undefined,
      (collider) => collider.handle !== owner && !this.ignores(collider),
    );
    if (hit && projectile.mode === 'impact' && config.explosion) {
      const position = { x: origin.x + movement.x * hit.time_of_impact * scale,
        y: origin.y + movement.y * hit.time_of_impact * scale };
      this.explosions.detonate(id, position, config.explosion);
      if (config.fragments) this.spawnFragments(config.fragments, position);
      return true;
    }
    const t = hit ? Math.max(0, hit.time_of_impact - 0.03) : 1;
    const x = origin.x / scale + movement.x * t, y = origin.y / scale + movement.y * t;
    const entry = this.createProjectile(id, config, x, y, direction, launchSpeed(charge) / scale, owner, wind);
    if (hit && projectile.mode === 'throwable' && projectile.throwable.stickToTerrain && !hit.collider.parent()) {
      entry.throwable?.stick(entry.body, {
        x: origin.x / scale + movement.x * hit.time_of_impact,
        y: origin.y / scale + movement.y * hit.time_of_impact,
      }, hit.normal1, entry.age);
      entry.previous = entry.body.translation();
    }
    return true;
  }

  private createProjectile(id: string, config: ProjectilePayload, x: number, y: number,
    direction: Point, speed: number, owner?: number, wind = 0) {
    const { projectile } = config;
    const angle = Math.atan2(direction.y, direction.x);
    const placed = projectile.mode === 'placed';
    // A position-based body stays at the resolved terrain contact for the entire fuse.
    const rigid = placed ? this.api.RigidBodyDesc.kinematicPositionBased() : this.api.RigidBodyDesc.dynamic()
      .setLinvel(direction.x * speed, direction.y * speed).setGravityScale(projectile.gravityScale)
      .setAngvel(projectile.orientToVelocity ? 0 : 7).setCcdEnabled(true);
    const body = this.world.createRigidBody(rigid.setTranslation(x, y));
    if (projectile.mode === 'throwable') {
      body.setAngularDamping(projectile.throwable.angularDamping);
    }
    try {
      const desc = this.api.ColliderDesc.ball(projectile.radius / scale)
        .setActiveHooks(this.api.ActiveHooks.FILTER_CONTACT_PAIRS)
        .setActiveEvents(this.api.ActiveEvents.COLLISION_EVENTS)
        .setFriction(0.55).setRestitution(projectile.restitution)
        .setRestitutionCombineRule(this.api.CoefficientCombineRule.Max);
      if (projectile.mode === 'throwable' || placed) desc.setCollisionGroups(throwableCollisionGroups);
      const collider = this.world.createCollider(desc, body);
      if (projectile.mode === 'impact' && wind !== 0) {
        body.addForce({ x: body.mass() * windAcceleration(wind) / scale, y: 0 }, true);
      }
      const entry: Projectile = { id, body, collider, owner, config, previous: { x, y }, angle,
        age: 0, lastBounce: -Infinity, speedBeforeStep: 0, nextTrail: 0,
        throwable: projectile.mode === 'throwable' ? new ThrowableProjectile(projectile.throwable) : undefined };
      this.projectiles.set(collider.handle, entry);
      if (projectile.mode === 'impact') this.emit({ type: 'rocket-start', id });
      return entry;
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
        const config = projectile.config.projectile;
        if (config.mode === 'throwable' && config.throwable.stickToTerrain) projectile.velocityBeforeStep = velocity;
      }
    }
    this.world.step(this.events, this.hooks);
  }

  resolve(dt: number) {
    let contacts: Map<Projectile, { center: Point; normal: Point }> | undefined;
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
          const fighter = hit && hit.collisionGroups() >>> 16 === fighterGroup;
          if (hit && (fighter || !parent?.isDynamic()) && this.impacts.get(projectile) === undefined) {
            this.impacts.set(projectile, fighter || parent?.isKinematic() ? other : undefined);
          }
        } else if (mode === 'impact') {
          this.impacts.set(projectile, undefined);
        } else if (mode === 'throwable') {
          const config = projectile.config.projectile;
          if (config.mode === 'throwable' && config.throwable.stickToTerrain) {
            const surface = this.world.getCollider(other);
            if (surface && !surface.parent() && !contacts?.has(projectile)) {
              const contact = this.terrainAttachment(projectile, surface, dt);
              if (contact) {
                (contacts ??= new Map()).set(projectile, contact);
                return;
              }
            }
          }
          if (contacts?.has(projectile)) return;
          projectile.throwable?.onContact(projectile.body);
          if (projectile.speedBeforeStep > 26 && projectile.age - projectile.lastBounce >= 0.12) {
            projectile.lastBounce = projectile.age;
            this.emit({ type: 'grenade-bounce' });
          }
        }
      }
    });
    let bursts: { config: FragmentBurstConfig; position: Point; normal?: Point }[] | undefined;
    for (const entry of this.projectiles.values()) {
      entry.age += dt;
      const contact = contacts?.get(entry);
      if (contact) entry.throwable?.stick(entry.body, contact.center, contact.normal, entry.age);
      const position = entry.body.translation();
      const x = position.x * scale, y = position.y * scale;
      const { mode, lifetime } = entry.config.projectile;
      const normal = entry.throwable?.surfaceNormal;
      const sticky = entry.config.projectile.mode === 'throwable' && entry.config.projectile.throwable.stickToTerrain;
      const expired = !normal && (mode === 'placed' ? entry.age + 1e-9 >= lifetime : entry.age >= lifetime);
      const outside = x < -220 || x > this.width + 220 || y > this.height + 220 || y < -600;
      const stopped = entry.throwable?.shouldDetonate(dt, entry.age, this.world, entry.body, entry.collider);
      const detonate = this.impacts.has(entry) || stopped || (mode === 'placed' && expired) || (entry.throwable && expired && !sticky && !entry.config.teleport);
      const removeExpired = expired && (!entry.config.teleport ||
        x < 0 || x > this.width || y < 0 || y > this.height);
      if (detonate || removeExpired || (mode !== 'throwable' && mode !== 'placed' && outside)) {
        this.remove(entry);
        if (stopped && entry.config.teleport && entry.owner !== undefined) {
          this.teleport(entry.owner, { x, y });
        } else if (detonate && entry.config.explosion) {
          const position = { x, y };
          this.explosions.detonate(entry.id, position, entry.config.explosion, this.impacts.get(entry));
          if (entry.config.fragments) (bursts ??= []).push({ config: entry.config.fragments, position, normal });
        }
      } else if (mode === 'impact' && (entry.age >= entry.nextTrail ||
        Math.hypot(x - entry.previous.x * scale, y - entry.previous.y * scale) >= 6)) {
        entry.nextTrail = entry.age + 0.038;
        this.emit({ type: 'rocket-trail', x: entry.previous.x * scale, y: entry.previous.y * scale });
      }
    }
    this.impacts.clear();
    // Register children after resolving this step, so their age and contacts start together.
    if (bursts) for (const { config, position, normal } of bursts) this.spawnFragments(config, position, normal);
  }

  private terrainAttachment(entry: Projectile, surface: Rapier.Collider, dt: number) {
    const radius = entry.config.projectile.radius / scale;
    const contact = surface.contactCollider(entry.collider, radius);
    if (contact) {
      const { point1: point, normal1: normal } = contact;
      return { center: { x: point.x + normal.x * radius, y: point.y + normal.y * radius }, normal };
    }
    let normal: Point | undefined;
    this.world.contactPair(surface, entry.collider, (manifold, flipped) => {
      if (normal || !manifold.numContacts()) return;
      const vector = manifold.normal();
      const sign = flipped ? -1 : 1;
      normal = { x: vector.x * sign, y: vector.y * sign };
    });
    if (normal) return { center: entry.body.translation(), normal };

    // A transient CCD contact may have no remaining manifold by the end of the step.
    const velocity = entry.velocityBeforeStep;
    if (!velocity) return;
    const travel = { x: velocity.x * dt, y: (velocity.y + this.world.gravity.y * entry.config.projectile.gravityScale * dt) * dt };
    const hit = this.world.castShape(entry.previous, 0, travel, new this.api.Ball(radius), 0, 1, true,
      this.api.QueryFilterFlags.ONLY_FIXED, undefined, undefined, undefined, (other) => other.handle === surface.handle);
    if (hit) return {
      center: { x: entry.previous.x + travel.x * hit.time_of_impact, y: entry.previous.y + travel.y * hit.time_of_impact },
      normal: hit.normal1,
    };
  }

  private spawnFragments(config: FragmentBurstConfig, origin: Point, normal?: Point) {
    const halfAngle = config.halfAngleDegrees * Math.PI / 180;
    const offset = config.projectile.radius + 1;
    const axis = normal ? Math.atan2(normal.y, normal.x) : -Math.PI / 2;
    for (let i = 0; i < config.count; i++) {
      const spread = config.count > 1 ? 2 * i / (config.count - 1) - 1 : 0;
      const angle = axis + halfAngle * spread;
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
        pivot: entry.config.projectile.pivot, width: entry.config.projectile.width,
        throwable: entry.throwable || entry.config.projectile.mode === 'placed' ? true : undefined,
        fuse: entry.config.projectile.mode === 'placed' ? Math.max(0, entry.config.projectile.lifetime - entry.age) : undefined };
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
