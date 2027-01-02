import { rocketWindAcceleration, windAcceleration } from '../battle/wind-config';
import type { EmitCue } from '../battle/presentation-cue';
import type * as Rapier from '@dimforge/rapier2d-compat';
import { characterConfig } from '../character/character-config';
import { fighterGroup, unitsPerMeter as scale } from '../physics/physics-units';
import type { ExplosionConfig, HitscanConfig, Point, WeaponConfig } from './weapon-config';
import type { ExplosionSystem } from './explosion-system';

interface Projectile {
  id: string;
  body: Rapier.RigidBody;
  collider: Rapier.Collider;
  owner: number;
  projectile: Exclude<WeaponConfig['projectile'], HitscanConfig>;
  explosion: ExplosionConfig;
  previous: Point;
  angle: number;
  flipX?: boolean;
  age: number;
  fuseAt: number;
  touchingTerrain: boolean;
  restingFor: number;
  stalledFrom?: Point & { age: number };
  lastBounce: number;
  speedBeforeStep: number;
  nextTrail: number;
  submerged?: boolean;
  warningTick?: number;
}

export interface ProjectilePose extends Point {
  id: string;
  art: string;
  rocketTrail?: boolean;
  flashRed?: boolean;
  flipX?: boolean;
  angle: number;
  pivot: Point;
  width: number;
}

const capacity = 16;
const stalledSeconds = 1;
const stalledDistance = characterConfig.collisionOffset / scale;
const ownerGrace = 0.16;
const minSupportNormal = Math.cos(characterConfig.maxSlopeDegrees * Math.PI / 180);
const grenadeGroup = 2;
const grenadeCollisionGroups = (grenadeGroup << 16) | (0xffff & ~(fighterGroup | grenadeGroup));

export class ProjectileManager {
  private readonly projectiles = new Map<number, Projectile>();
  private readonly impacts = new Set<Projectile>();
  private readonly events: Rapier.EventQueue;
  private serial = 0;
  private teleportFlight?: Projectile;
  private hitscanImpact?: { id: string; point: Point; target?: Point; explosion: ExplosionConfig;
    direct?: { handle: number; direction: Point; liftSpeed: number; airLiftLimit: number } };

  constructor(
    private readonly api: typeof Rapier,
    private readonly world: Rapier.World,
    private readonly explosions: ExplosionSystem,
    private readonly width: number,
    private readonly height: number,
    private readonly waterY: number | undefined,
    private readonly emit: EmitCue,
    private readonly ownerAlive: (handle: number) => boolean,
    private readonly hitFighter: (handle: number, damage: number, horizontal: number, lift: number, airLiftLimit: number) => void,
    private readonly teleport: (handle: number, position: Point, radius: number) => void,
  ) {
    this.events = new api.EventQueue(true);
  }

  get teleportInFlight() { return this.teleportFlight !== undefined; }
  get canLaunch() { return this.count < capacity && !this.teleportInFlight; }

  get count() { return this.projectiles.size; }

  *rocketIds() {
    for (const { id, projectile } of this.projectiles.values()) {
      if (projectile.mode === 'impact') yield id;
    }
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

  launch(config: WeaponConfig, owner: number, origin: Point, muzzle: Point, direction: Point, charge: number, wind: number, facing: -1 | 1) {
    if (!this.canLaunch) return;
    const id = `projectile-${++this.serial}`;
    const { projectile } = config;
    if (projectile.mode === 'hitscan') {
      this.fireHitscan(id, config.id, projectile, config.explosion, config.level, owner, origin, muzzle, direction);
      return;
    }
    const hitsFighters = projectile.mode === 'impact' || (projectile.mode === 'teleport' && projectile.hitsFighters);
    const affectedByWind = projectile.mode === 'impact' || (projectile.mode === 'teleport' && projectile.affectedByWind);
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
      0, 1, true, this.api.QueryFilterFlags.EXCLUDE_SENSORS |
        (!hitsFighters ? this.api.QueryFilterFlags.ONLY_FIXED : 0), undefined, undefined, undefined,
      (collider) => collider.handle !== owner && !this.ignores(collider),
    );
    if (hit && projectile.mode === 'impact') {
      const position = { x: origin.x + movement.x * hit.time_of_impact * scale,
        y: origin.y + movement.y * hit.time_of_impact * scale };
      const underwater = this.rocketInWater(position.x, position.y);
      if (underwater) this.emit({ type: 'water-splash', projectile: true });
      this.explosions.detonate(id, position, config.explosion, position, { underwater });
      return;
    }
    const t = hit ? Math.max(0, hit.time_of_impact - 0.03) : 1;
    const x = origin.x / scale + movement.x * t, y = origin.y / scale + movement.y * t;
    const speed = (config.minSpeed + (config.maxSpeed - config.minSpeed) * charge) / scale;
    const body = this.world.createRigidBody(this.api.RigidBodyDesc.dynamic().setTranslation(x, y)
      .setLinvel(direction.x * speed, direction.y * speed).setGravityScale(projectile.gravityScale)
      .setAngvel(projectile.mode !== 'impact' ? projectile.spinSpeed * facing : 0)
      .setAngularDamping(projectile.mode !== 'impact' ? projectile.angularDamping : 0).setCcdEnabled(true));
    try {
      const desc = this.api.ColliderDesc.ball(projectile.radius / scale)
        .setActiveHooks(this.api.ActiveHooks.FILTER_CONTACT_PAIRS)
        .setFriction(projectile.mode !== 'impact' ? projectile.friction : 0.55)
        .setRestitution(projectile.restitution).setRestitutionCombineRule(this.api.CoefficientCombineRule.Max);
      if (projectile.mode !== 'impact') {
        desc.setFrictionCombineRule(this.api.CoefficientCombineRule.Min);
        if (!hitsFighters) desc.setCollisionGroups(grenadeCollisionGroups);
      }
      else desc.setActiveEvents(this.api.ActiveEvents.COLLISION_EVENTS);
      const collider = this.world.createCollider(desc, body);
      if (affectedByWind && wind !== 0) {
        const acceleration = projectile.mode === 'impact' ? rocketWindAcceleration(wind) : windAcceleration(wind);
        body.addForce({ x: body.mass() * acceleration / scale, y: 0 }, true);
      }
      const flipX = config.held.oneHand ? facing !== config.held.nativeDirection : undefined;
      const entry = { id, body, collider, owner, projectile, explosion: config.explosion, previous: { x, y }, angle, flipX, age: 0,
        fuseAt: Infinity, touchingTerrain: false, restingFor: 0, lastBounce: -Infinity, speedBeforeStep: 0, nextTrail: 0 };
      this.projectiles.set(collider.handle, entry);
      if (projectile.mode === 'teleport') this.teleportFlight = entry;
      if (projectile.mode === 'impact') this.emit({ type: 'rocket-start', id });
    } catch (error) {
      this.world.removeRigidBody(body);
      throw error;
    }
  }

  private fireHitscan(id: string, weaponId: WeaponConfig['id'], config: HitscanConfig, explosion: ExplosionConfig, level: number, owner: number,
    origin: Point, muzzle: Point, direction: Point) {
    const flags = this.api.QueryFilterFlags.EXCLUDE_SENSORS;
    const cast = (from: Point, along: Point, range: number) => this.world.castRay(
      new this.api.Ray({ x: from.x / scale, y: from.y / scale }, along), range / scale, true,
      flags, undefined, undefined, undefined,
      collider => collider.handle !== owner && !this.ignores(collider),
    );
    const dx = muzzle.x - origin.x, dy = muzzle.y - origin.y;
    const muzzleDistance = Math.hypot(dx, dy);
    const muzzleDirection = muzzleDistance ? { x: dx / muzzleDistance, y: dy / muzzleDistance } : direction;
    const near = muzzleDistance ? cast(origin, muzzleDirection, muzzleDistance) : undefined;
    const start = near
      ? { x: origin.x + muzzleDirection.x * near.timeOfImpact * scale, y: origin.y + muzzleDirection.y * near.timeOfImpact * scale }
      : muzzle;

    const angle = Math.atan2(direction.y, direction.x);
    const spread = config.spreadDegrees * Math.PI / 180;
    const traces: Point[] = [];
    let impact: { point: Point; target?: Point; distance: number; handle: number } | undefined;
    for (let i = 0; i < config.traceCount; i++) {
      const offset = config.traceCount > 1 ? i / (config.traceCount - 1) - 0.5 : 0;
      const along = { x: Math.cos(angle + offset * spread), y: Math.sin(angle + offset * spread) };
      const hit = near ?? cast(start, along, config.range);
      const distance = near ? 0 : hit ? hit.timeOfImpact * scale : config.range;
      const point = { x: start.x + distance * along.x, y: start.y + distance * along.y };
      traces.push(point);
      if (!hit) continue;
      const center = hit.collider.parent() ? hit.collider.translation() : undefined;
      const target = center && { x: center.x * scale, y: center.y * scale };
      // Resolve one impact for the entire shot. A fighter hit takes priority
      // over terrain struck by a different trace.
      if (!impact || (target && !impact.target) || (!!target === !!impact.target && distance < impact.distance)) {
        impact = { point, target, distance, handle: hit.collider.handle };
      }
    }
    const automatic = config.automatic;
    this.emit({ type: automatic ? 'automatic-shot' : 'shotgun-shot', ...start, angle, traces, level, weaponId });
    if (impact) this.hitscanImpact = { id, point: impact.point, target: impact.target, explosion,
      direct: automatic && { handle: impact.handle, direction, liftSpeed: automatic.liftSpeed, airLiftLimit: automatic.airLiftLimit } };
  }

  step() {
    if (!this.count) { this.world.step(); return; }
    for (const projectile of this.projectiles.values()) {
      const position = projectile.body.translation();
      projectile.previous.x = position.x;
      projectile.previous.y = position.y;
      if (projectile.projectile.mode !== 'impact') {
        const velocity = projectile.body.linvel();
        projectile.speedBeforeStep = Math.hypot(velocity.x, velocity.y) * scale;
      }
    }
    this.world.step(this.events, this.hooks);
  }

  resolve(dt: number) {
    // Apply the impulse after character movement, as with other projectile hits.
    const impact = this.hitscanImpact;
    this.hitscanImpact = undefined;
    if (impact) this.emit({ type: impact.target ? 'character-hit' : 'terrain-hit' });
    if (impact?.direct) {
      const { handle, direction, liftSpeed, airLiftLimit } = impact.direct;
      const { maxDamage, impulseSpeed, cutRadius } = impact.explosion;
      this.hitFighter(handle, maxDamage, direction.x * impulseSpeed, liftSpeed, airLiftLimit);
      if (this.explosions.cut(impact.point, cutRadius)) this.emit({ type: 'automatic-impact', ...impact.point });
    } else if (impact) this.explosions.detonate(impact.id, impact.point, impact.explosion, impact.target, { hitscan: true });
    this.events.drainCollisionEvents((a, b, started) => {
      if (!started) return;
      const projectile = this.projectiles.get(a) ?? this.projectiles.get(b);
      if (!projectile || projectile.projectile.mode !== 'impact') return;
      const other = projectile.collider.handle === a ? b : a;
      if (this.projectiles.has(other)) return;
      if (other !== projectile.owner || projectile.age >= ownerGrace) this.impacts.add(projectile);
    });
    for (const entry of this.projectiles.values()) {
      entry.age += dt;
      const position = entry.body.translation();
      const x = position.x * scale, y = position.y * scale;
      const projectile = entry.projectile;
      if (projectile.mode !== 'impact') {
        const { radius } = projectile;
        const waterContactY = projectile.mode === 'teleport' ? y + radius : y;
        if (this.waterY !== undefined && waterContactY >= this.waterY) {
          this.emit({ type: 'water-splash', projectile: true });
          this.remove(entry);
          continue;
        }
        // Rapier can start a contact pair while the shapes are still separated.
        // Check each step for actual contact, including persistent pairs.
        let slow = false;
        if (projectile.mode === 'teleport') {
          const velocity = entry.body.linvel();
          slow = Math.hypot(velocity.x, velocity.y) * scale < projectile.stopSpeed;
        }
        const contact = this.terrainContact(entry.collider, slow);
        const touchingTerrain = contact !== undefined;
        if (touchingTerrain) {
          if (projectile.mode === 'timer' && entry.fuseAt === Infinity) {
            entry.fuseAt = entry.age + projectile.fuseSeconds;
          }
          if (!entry.touchingTerrain && entry.speedBeforeStep > 26 && entry.age - entry.lastBounce >= 0.12) {
            entry.lastBounce = entry.age;
            this.emit({ type: 'grenade-bounce', gain: Math.min(1, 0.16 + entry.speedBeforeStep / 380) });
          }
        }
        entry.touchingTerrain = touchingTerrain;
        // There is no top limit. Once fully past a side, only inward motion can bring it back.
        const left = x + radius < 0;
        const right = x - radius > this.width;
        const vx = left || right ? entry.body.linvel().x : 0;
        const outside = y - radius > this.height || (left && vx <= 0) || (right && vx >= 0);
        if (projectile.mode === 'teleport') {
          if (outside || !this.ownerAlive(entry.owner)) {
            this.remove(entry);
            continue;
          }
          const supported = contact === 'support';
          entry.restingFor = supported && slow ? entry.restingFor + dt : 0;
          if (entry.restingFor + 1e-9 >= projectile.stopSeconds) {
            this.remove(entry);
            this.teleport(entry.owner, { x, y }, radius);
          } else if (supported || !slow) {
            entry.stalledFrom = undefined;
          } else {
            // A wedged grenade can keep jittering without ever going to sleep.
            // Only discard it after staying within the collision tolerance.
            const stalled = entry.stalledFrom;
            if (!stalled || Math.hypot(position.x - stalled.x, position.y - stalled.y) > stalledDistance) {
              entry.stalledFrom = { ...position, age: entry.age };
            } else if (entry.age - stalled.age + 1e-9 >= stalledSeconds) {
              this.remove(entry);
            }
          }
          continue;
        }
        const fuseElapsed = entry.age + 1e-9 >= entry.fuseAt;
        const remaining = entry.fuseAt - entry.age;
        if (!outside && !fuseElapsed && remaining <= 1 + 1e-9) {
          const tick = Math.floor((1 - remaining + 1e-9) * 4);
          if (tick !== entry.warningTick) {
            entry.warningTick = tick;
            this.emit({ type: 'grenade-tick' });
          }
        }
        if (outside || fuseElapsed) {
          this.remove(entry);
          if (!outside) this.explosions.detonate(entry.id, { x, y }, entry.explosion);
        }
        continue;
      }

      const underwater = this.rocketInWater(x, y);
      if (!entry.submerged && underwater) {
        entry.submerged = true;
        this.emit({ type: 'water-splash', projectile: true });
      }
      const impact = this.impacts.has(entry);
      const outside = x < -220 || x > this.width + 220 || y > this.height + 220 || y < -600;
      if (impact || outside || entry.age >= projectile.lifetime) {
        this.remove(entry);
        if (impact) {
          const position = { x, y };
          this.explosions.detonate(entry.id, position, entry.explosion, position, { underwater });
        }
      } else if (entry.age >= entry.nextTrail ||
        Math.hypot(x - entry.previous.x * scale, y - entry.previous.y * scale) >= 6) {
        entry.nextTrail = entry.age + 0.038;
        this.emit({ type: 'rocket-trail', x: entry.previous.x * scale, y: entry.previous.y * scale });
      }
    }
    this.impacts.clear();
  }

  private rocketInWater(x: number, y: number) {
    return this.waterY !== undefined && y >= this.waterY && x >= 0 && x <= this.width;
  }

  private terrainContact(projectile: Rapier.Collider, checkSupport: boolean) {
    let contact: 'touch' | 'support' | undefined;
    this.world.contactPairsWith(projectile, (terrain) => {
      if (contact === 'support' || (!checkSupport && contact) || terrain.parent() !== null || terrain.isSensor()) return;
      this.world.contactPair(projectile, terrain, (manifold, flipped) => {
        if (contact === 'support') return;
        for (let i = 0; i < manifold.numContacts(); i++) {
          if (manifold.contactDist(i) <= 0 || manifold.contactImpulse(i) > 0) {
            contact ??= 'touch';
            if (!checkSupport) return;
            const normal = manifold.normal();
            const sign = flipped ? -1 : 1;
            if (normal.y * sign >= minSupportNormal) {
              // Probe along this manifold's normal. A nearest-point query on
              // a polyline can return the wall instead of the floor.
              const ray = new this.api.Ray(projectile.translation(), { x: normal.x * sign, y: normal.y * sign });
              const support = terrain.castRayAndGetNormal(ray, projectile.radius() + characterConfig.collisionOffset / scale, false);
              if (support && -support.normal.y >= minSupportNormal) contact = 'support';
            }
            return;
          }
        }
      });
    });
    return contact;
  }

  resetInterpolation() {
    for (const entry of this.projectiles.values()) entry.previous = entry.body.translation();
  }

  *poses(alpha: number): Iterable<ProjectilePose> {
    for (const entry of this.projectiles.values()) {
      const position = entry.body.translation();
      const projectile = entry.projectile;
      if (projectile.mode === 'impact') {
        const velocity = entry.body.linvel();
        if (velocity.x || velocity.y) entry.angle = Math.atan2(velocity.y, velocity.x);
      } else {
        entry.angle = entry.body.rotation();
      }
      const remaining = entry.fuseAt - entry.age;
      const flashRed = projectile.mode === 'timer' && remaining <= projectile.warningSeconds + 1e-9 &&
        Math.floor((projectile.warningSeconds - remaining + 1e-9) * 8) % 2 === 0;
      yield { id: entry.id, art: projectile.art, rocketTrail: projectile.mode === 'impact', flashRed, flipX: entry.flipX,
        x: (entry.previous.x + (position.x - entry.previous.x) * alpha) * scale,
        y: (entry.previous.y + (position.y - entry.previous.y) * alpha) * scale, angle: entry.angle,
        pivot: entry.projectile.pivot, width: entry.projectile.width };
    }
  }

  private remove(entry: Projectile) {
    this.projectiles.delete(entry.collider.handle);
    if (this.teleportFlight === entry) this.teleportFlight = undefined;
    if (entry.projectile.mode === 'impact') this.emit({ type: 'rocket-stop', id: entry.id });
    this.world.removeRigidBody(entry.body);
  }

  clear() {
    this.hitscanImpact = undefined;
    for (const entry of this.projectiles.values()) this.remove(entry);
    this.impacts.clear();
    this.events.clear();
  }

  dispose() {
    this.clear();
    this.events.free();
  }
}
