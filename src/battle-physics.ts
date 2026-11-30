import type { EmitCue } from './presentation-cue';
import type { BattleAction } from './battle/battle-manager';
import type { BattlePort } from './battle-port';
import { chooseDuelSpawns } from './battle/duel-spawn';
import type { SpawnPosition } from './battle/duel-spawn';
import mapConfig from './assets/geometry-map/map_config.json';
import { characterConfig } from './character-config';
import type * as Rapier from '@dimforge/rapier2d-compat';
import type { TerrainState, SolidChunk, TerrainChange } from './terrain-state';
import { containsSolid, exposedEdges } from './terrain-boundary';
import type { Segment } from './terrain-boundary';
import { polygonScale } from './terrain-polygons';

import { CharacterController } from './character-controller';
import type { CharacterCommand } from './character-controller';
import { fighterGroup, unitsPerMeter } from './physics-units';
import { ExplosionSystem } from './explosion-system';
import type { ExplosionTarget } from './explosion-system';
import { ProjectileManager } from './projectile-manager';
import type { HitscanConfig, Point, TerrainToolConfig, WeaponConfig } from './weapon-config';
import type { TerrainToolRun } from './weapon-controller';
import { WeaponController } from './weapon-controller';
const polygonUnitsPerMeter = polygonScale * unitsPerMeter;
export const timestep = 1 / 60;
export const characterCounts = [1, 4, 8, 16] as const;
export type CharacterCount = typeof characterCounts[number];
const idleCommand: CharacterCommand = { direction: 0 };
const noInput = () => idleCommand;
const friction = 0.7;

interface Boundary {
  edges: Segment[];
  collider: Rapier.Collider;
}

function sameEdges(a: Segment[], b: Segment[]) {
  return a.length === b.length && a.every((edge, i) => edge.every((value, j) => value === b[i][j]));
}

function distanceSquared([ax, ay, bx, by]: Segment, x: number, y: number) {
  const dx = bx - ax, dy = by - ay;
  const length = dx * dx + dy * dy;
  const t = length ? Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / length)) : 0;
  return (x - ax - t * dx) ** 2 + (y - ay - t * dy) ** 2;
}

function sweepTouchesEdge(sweep: Segment, edge: Segment, radiusSquared: number) {
  const [ax, ay, bx, by] = sweep, [cx, cy, dx, dy] = edge;
  if (distanceSquared(edge, ax, ay) <= radiusSquared || distanceSquared(edge, bx, by) <= radiusSquared ||
      distanceSquared(sweep, cx, cy) <= radiusSquared || distanceSquared(sweep, dx, dy) <= radiusSquared) return true;
  // The closest points can also be an intersection inside both segments.
  const side = (x: number, y: number, ux: number, uy: number, vx: number, vy: number) =>
    (vx - ux) * (y - uy) - (vy - uy) * (x - ux);
  return side(cx, cy, ax, ay, bx, by) * side(dx, dy, ax, ay, bx, by) < 0 &&
    side(ax, ay, cx, cy, dx, dy) * side(bx, by, cx, cy, dx, dy) < 0;
}

export class BattlePhysics<Actor extends CharacterController = CharacterController> {
  protected readonly characters: Actor[] = [];
  protected activeIndex = 0;
  protected battle?: BattlePort;
  readonly weapon: WeaponController;
  protected readonly world: Rapier.World;
  protected readonly boundaries = new Map<SolidChunk, Boundary>();
  private readonly unsubscribe: () => void;
  protected terrainMs = 0;
  protected changedChunks = 0;
  protected differenceMs = 0;
  protected triangulationMs = 0;
  private terrainRevision = 0;

  get character() { return this.characters[this.activeIndex]; }

  constructor(
    protected readonly api: typeof Rapier,
    protected readonly terrain: TerrainState,
    protected readonly width: number,
    protected readonly height: number,
    private readonly emit: EmitCue,
    private readonly createActor: (...args: ConstructorParameters<typeof CharacterController>) => Actor,
    recoil?: (actor: CharacterController, held: WeaponConfig['held']) => void,
  ) {
    this.world = new api.World({ x: 0, y: 9.81 });
    this.world.timestep = timestep;
    this.world.maxCcdSubsteps = 2;
    const explosions = new ExplosionSystem(terrain, () => this.explosionTargets(),
      (id, position, config, directCollider) => {
        const directSlot = directCollider === undefined ? undefined :
          this.characters.findIndex(({ colliderHandle }) => colliderHandle === directCollider);
        this.battle?.explosion(id, position, config, directSlot);
      }, emit);
    const projectiles = new ProjectileManager(api, this.world, explosions, width, height, emit,
      (owner, position) => this.teleport(owner, position));
    this.weapon = new WeaponController(projectiles, explosions, (action) => this.command(action),
      (weapon, shooter, muzzle, direction, config) => this.fireHitscan(weapon, shooter, muzzle, direction, config),
      (origin, direction, config) => this.terrainToolContact(origin, direction, config),
      (tool, dt) => this.driveTerrainTool(tool, dt), (tool) => this.closeTerrainToolCut(tool), recoil);
    try {
      const start = performance.now();
      for (const chunk of terrain.solidChunks()) this.updateBoundary(chunk);
      this.terrainMs = performance.now() - start;
    } catch (error) {
      this.weapon.dispose();
      this.world.free();
      throw error;
    }
    this.unsubscribe = terrain.onChange((change) => this.updateTerrain(change));
  }

  setCharacterCount(count: CharacterCount) {
    if (!this.battle) this.resizeRoster(count);
  }

  resetScenario(count: number, battle?: BattlePort,
    positions?: readonly (SpawnPosition & { facing: -1 | 1 })[]) {
    this.weapon.reset();
    this.resetExtras();
    this.resizeRoster(0);
    this.battle = battle;
    this.terrain.reset();

    // Refresh Rapier's queries after rebuilding terrain and before adding the fighters.
    if (!positions && battle && count === 2) this.world.step();
    const spawns = positions ?? (battle && count === 2 ? this.planDuelSpawns() : undefined);
    this.resizeRoster(count);
    spawns?.forEach((spawn, slot) => this.characters[slot].spawnAt(spawn, spawn.facing));
  }

  private planDuelSpawns() {
    const { radius, halfSegment, spawnClearance, collisionOffset, groundReach, maxSlopeDegrees } = characterConfig;
    const height = halfSegment + radius;
    const shape = new this.api.Capsule(halfSegment / unitsPerMeter, radius / unitsPerMeter);
    const minGroundNormal = Math.cos(maxSlopeDegrees * Math.PI / 180);
    const resolve = ({ x, y }: SpawnPosition) => {
      const startY = y - height - spawnClearance;
      if (x < radius || x > this.width - radius || startY < height || startY + height > this.height) return;
      const start = { x: x / unitsPerMeter, y: startY / unitsPerMeter };
      const flags = this.api.QueryFilterFlags.EXCLUDE_SENSORS;
      if (this.overlapsSolid(x, startY, 0) || this.world.intersectionWithShape(start, 0, shape, flags)) return;

      const hit = this.world.castShape(start, 0, { x: 0, y: 1 }, shape,
        collisionOffset / unitsPerMeter, (spawnClearance + radius + groundReach) / unitsPerMeter,
        true, this.api.QueryFilterFlags.ONLY_FIXED | flags);
      if (!hit || -hit.normal1.y < minGroundNormal) return;
      const center = { x: start.x, y: start.y + hit.time_of_impact };
      const centerY = center.y * unitsPerMeter;
      if (centerY + height > this.height || this.overlapsSolid(x, centerY, 0) ||
        this.world.intersectionWithShape(center, 0, shape, flags)) return;
      return { x, y: centerY };
    };

    return chooseDuelSpawns(mapConfig.spawnPoints, this.width, resolve, (left, right) =>
      Math.hypot(right.x - left.x, Math.max(0, Math.abs(right.y - left.y) - 2 * halfSegment)) >
        2 * radius + collisionOffset, Math.random);
  }

  get arenaWidth() { return this.width; }
  get arenaHeight() { return this.height; }
  get gravity() { return this.world.gravity.y * unitsPerMeter; }

  private hitscanRay(shooter: CharacterController, from: Point, to: Point) {
    const ray = new this.api.Ray({ x: from.x / unitsPerMeter, y: from.y / unitsPerMeter },
      { x: (to.x - from.x) / unitsPerMeter, y: (to.y - from.y) / unitsPerMeter });
    const flags = this.api.QueryFilterFlags.EXCLUDE_SENSORS;
    const hit = this.world.castRayAndGetNormal(ray, 1, true, flags, undefined, undefined, undefined,
      (collider) => collider.handle !== shooter.colliderHandle && !this.weapon.projectiles.ignores(collider) &&
        (!collider.parent()?.isDynamic() || collider.collisionGroups() >>> 16 === fighterGroup));
    if (!hit) return;
    const { x, y } = ray.pointAt(hit.timeOfImpact);
    return { collider: hit.collider, normal: hit.normal, position: { x: x * unitsPerMeter, y: y * unitsPerMeter } };
  }

  private traceHitscanVolley(shooter: CharacterController, muzzle: Point, direction: Point, config: HitscanConfig) {
    const angle = Math.atan2(direction.y, direction.x);
    // Keep the ray origin on the near side when the weapon art clips through terrain.
    const origin = shooter.position;
    const insideTerrain = this.overlapsSolid(origin.x, origin.y, 0);
    const from = insideTerrain || this.terrainHit(origin, muzzle) || this.overlapsSolid(muzzle.x, muzzle.y, 0)
      ? origin : muzzle;
    const spread = config.spreadDegrees * Math.PI / 180;
    const rounds = Array.from({ length: config.rounds }, (_, index) => {
      const offset = config.rounds === 1 ? 0 : spread * (index / (config.rounds - 1) - 0.5);
      const ray = { x: Math.cos(angle + offset), y: Math.sin(angle + offset) };
      if (insideTerrain) return { end: from, terrain: false, normal: undefined, direction: ray, target: undefined };
      const end = { x: from.x + ray.x * config.range, y: from.y + ray.y * config.range };
      const hit = this.hitscanRay(shooter, from, end);
      const terrain = !!hit && !hit.collider.parent();
      return { end: hit?.position ?? end, terrain, direction: ray, normal: hit?.normal,
        target: terrain ? undefined : hit?.collider.handle };
    });
    return { from, angle, rounds };
  }

  hitscanHits(shooter: CharacterController, target: CharacterController, held: WeaponConfig['held'],
    config: HitscanConfig, angle: number, facing: number) {
    const { muzzle, direction } = shooter.weaponRay(held, angle, facing);
    const origin = { x: shooter.position.x + muzzle.x, y: shooter.position.y + muzzle.y };
    const { rounds } = this.traceHitscanVolley(shooter, origin, direction, config);
    return rounds.filter((round) => round.target === target.colliderHandle).length;
  }

  private fireHitscan(weapon: string, shooter: CharacterController, muzzle: Point, direction: Point, config: HitscanConfig) {
    // Collect all contacts before applying damage or rebuilding the terrain.
    const { from, angle, rounds } = this.traceHitscanVolley(shooter, muzzle, direction, config);
    this.emit({ type: 'hitscan-volley', weapon, from, angle, ends: rounds.map(({ end }) => end),
      slot: this.characters.findIndex((actor) => actor === shooter) });

    const cuts = rounds.filter(({ terrain }) => terrain).map(({ end, normal, direction: ray }) => {
      const radius = config.cutRadius;
      if (!normal || !config.cutDepth) return { ...end, radius };
      const { min, max } = config.cutDepth;
      const incidence = Math.min(1, Math.abs(ray.x * normal.x + ray.y * normal.y));
      const depth = min + (max - min) * Math.random() ** (2 - incidence);
      // Start the sweep on the entry side and place the far cap within the sampled depth.
      return {
        x: end.x - ray.x * radius,
        y: end.y - ray.y * radius,
        to: { x: end.x + ray.x * (depth - radius), y: end.y + ray.y * (depth - radius) },
        radius,
      };
    });
    if (cuts.length) this.terrain.cutBatch(cuts);

    for (const [slot, actor] of this.characters.entries()) {
      let hits = 0;
      let x = 0, y = 0;
      for (const round of rounds) {
        if (round.target !== actor.colliderHandle) continue;
        hits++;
        x += round.direction.x;
        y += round.direction.y;
      }
      if (!hits) continue;
      const impulse = config.impulseSpeed / config.rounds;
      const horizontal = x * impulse;
      const vertical = Math.min(-(config.liftSpeed ?? 48) * hits / config.rounds, y * impulse);
      if (config.knockbackLimit) actor.applyBulletImpulse(horizontal, vertical, config.knockbackLimit);
      else actor.applyBlast(horizontal, vertical);
      this.battle?.directHit(slot, hits * config.damage);
    }
  }

  terrainHit(from: Point, to: Point): Point | undefined {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const ray = new this.api.Ray({ x: from.x / unitsPerMeter, y: from.y / unitsPerMeter },
      { x: dx / unitsPerMeter, y: dy / unitsPerMeter });
    const hit = this.world.castRay(ray, 1, true, this.api.QueryFilterFlags.ONLY_FIXED);
    return hit ? { x: from.x + dx * hit.timeOfImpact, y: from.y + dy * hit.timeOfImpact } : undefined;
  }

  canWalk(direction: -1 | 1) {
    return this.character.canWalk(direction, 3 * timestep);
  }

  projectileTerrainHit(from: Point, to: Point, radius: number): Point | undefined {
    return this.projectileTerrainContact(from, to, radius)?.position;
  }

  projectileTerrainContact(from: Point, to: Point, radius: number) {
    return this.botSweep(from, to, new this.api.Ball(radius / unitsPerMeter));
  }

  get botTerrainRevision() { return this.terrainRevision; }

  botDestination(direction: -1 | 1, kind: 'walk' | 'jump' | 'backflip', walkSteps = 3): Point | undefined {
    const config = characterConfig;
    const shape = new this.api.Capsule(config.halfSegment / unitsPerMeter, config.radius / unitsPerMeter);
    const origin = this.character.position;
    if (!this.character.onGround) return;
    const inBounds = ({ x, y }: Point) =>
      x >= config.radius * 2 && x <= this.width - config.radius * 2 && y < this.height - config.radius * 2;
    const slope = Math.cos(config.maxSlopeDegrees * Math.PI / 180);
    const landable = (position: Point, normalY: number) =>
      -normalY >= slope && inBounds(position) && !this.characters.some((actor) =>
        actor !== this.character && actor.blocksSpawn(position.x, position.y, config.radius));

    if (kind === 'walk') {
      if (!this.canWalk(direction)) return;
      let position = origin;
      for (let step = 0; step < walkSteps * 4; step++) {
        const next = { x: position.x + direction * 4, y: position.y - config.stepHeight };
        const top = { x: position.x, y: next.y };
        if (!inBounds(next) || this.botSweep(position, top, shape) || this.botSweep(top, next, shape)) break;
        const surface = this.botSweep(next, { x: next.x, y: position.y + config.stepHeight }, shape);
        if (!surface || !landable(surface.position, surface.normalY)) break;
        position = surface.position;
      }
      return position !== origin ? position : undefined;
    }

    const speed = kind === 'backflip' ? config.backflipBackwardSpeed : config.jumpForwardSpeed;
    const rise = kind === 'backflip' ? config.backflipSpeed : config.jumpSpeed;
    let from = origin;
    // Conservative capsule sweep of the normal launch arc, with no air steering.
    for (let step = 1; step <= 16; step++) {
      const t = step * 0.0625;
      const to = { x: origin.x + direction * speed * t, y: origin.y - rise * t + config.gravity * t * t / 2 };
      const surface = this.botSweep(from, to, shape);
      if (surface) {
        if (to.y >= from.y && Math.abs(surface.position.x - origin.x) > config.radius * 2 &&
            landable(surface.position, surface.normalY)) return surface.position;
        return;
      }
      if (!inBounds(to)) return;
      from = to;
    }
  }

  private botSweep(from: Point, to: Point, shape: Rapier.Shape) {
    const dx = to.x - from.x, dy = to.y - from.y;
    if (dx === 0 && dy === 0) return;
    const hit = this.world.castShape({ x: from.x / unitsPerMeter, y: from.y / unitsPerMeter }, 0,
      { x: dx / unitsPerMeter, y: dy / unitsPerMeter }, shape, 0, 1, false,
      this.api.QueryFilterFlags.ONLY_FIXED | this.api.QueryFilterFlags.EXCLUDE_SENSORS);
    if (hit) return {
      position: { x: from.x + dx * hit.time_of_impact, y: from.y + dy * hit.time_of_impact },
      normalX: hit.normal1.x, normalY: hit.normal1.y,
    };
  }

  fighterAt(slot: number) { return this.characters[slot]; }
  command(action: BattleAction) { return this.battle?.command(action) ?? true; }

  protected resizeRoster(count: number) {
    this.weapon.activate(undefined);
    if (this.activeIndex >= count) this.activeIndex = 0;
    while (this.characters.length > count) this.characters.pop()!.dispose();
    while (this.characters.length < count) {
      const index = this.characters.length;
      const character = this.createActor(this.api, this.world, this.width, this.height,
        (x, y, radius) => this.overlapsSolid(x, y, radius), index, (x, y) =>
          this.characters.some((other, i) => i !== index && other.blocksSpawn(x, y, 10)),
        (collider) => !this.weapon.projectiles.ignores(collider), () => {
          if (!this.battle) return false;
          this.battle.fall(index);
          return true;
        }, this.emit);
      this.characters.push(character);
      this.actorAdded(character);
    }
    this.weapon.activate(this.character);
    if (this.character) this.bringActiveCharacterToFront();
  }

  protected bringActiveCharacterToFront() {}
  protected actorAdded(_actor: Actor) {}
  protected resetExtras() {}

  selectCharacter(index: number) {
    if (Number.isInteger(index) && index >= 0 && index < this.characters.length && index !== this.activeIndex) {
      this.activeIndex = index;
      this.weapon.activate(this.character);
      this.bringActiveCharacterToFront();
    }
  }

  protected *explosionTargets(): Iterable<ExplosionTarget> {
    for (const character of this.characters) {
      if (character.visible) {
        yield { position: character.position, accelerate: (x, y) => character.applyBlast(x, y) };
      }
    }
  }

  private updateBoundary(chunk: SolidChunk) {
    const edges = exposedEdges(this.terrain, chunk);
    const previous = this.boundaries.get(chunk);
    if (previous && sameEdges(previous.edges, edges)) return;

    if (edges.length) {
      const positions: number[] = [];
      const indices: number[] = [];
      const vertices = new Map<string, number>();
      function vertex(x: number, y: number) {
        const px = Math.fround(x / polygonUnitsPerMeter);
        const py = Math.fround(y / polygonUnitsPerMeter);
        const key = `${px},${py}`;
        const existing = vertices.get(key);
        if (existing !== undefined) return existing;
        const index = positions.length / 2;
        vertices.set(key, index);
        positions.push(px, py);
        return index;
      }
      for (const [ax, ay, bx, by] of edges) {
        const a = vertex(ax, ay), b = vertex(bx, by);
        // Clipper can preserve edges shorter than Rapier's Float32 resolution.
        if (a !== b) indices.push(a, b);
      }
      if (indices.length) {
        const collider = this.world.createCollider(this.api.ColliderDesc.polyline(
          new Float32Array(positions), new Uint32Array(indices), this.api.PolylineFlags.ORIENTED,
        ).setFriction(friction));
        this.boundaries.set(chunk, { edges, collider });
        if (previous) this.world.removeCollider(previous.collider, true);
        return;
      }
    }
    this.boundaries.delete(chunk);
    if (previous) this.world.removeCollider(previous.collider, true);
  }

  protected updateTerrain(change: TerrainChange) {
    this.terrainRevision++;
    const start = performance.now();
    const affected = new Set(change.chunks);
    for (const { column, row } of change.chunks) {
      // A cut can reveal the neighboring side of a seam without changing its solid polygon.
      for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
        const neighbor = this.terrain.solidChunk(column + dx, row + dy);
        if (neighbor) affected.add(neighbor);
      }
    }
    for (const chunk of affected) this.updateBoundary(chunk);
    this.terrainMs = performance.now() - start;
    for (const character of this.characters) character.terrainChanged(change.restored);

    this.changedChunks = change.chunks.length;
    this.differenceMs = change.differenceMs;
    this.triangulationMs = change.triangulationMs;
  }

  teleportLanding(position: Point) {
    if (position.x < 0 || position.x > this.width || position.y < 0 || position.y > this.height) return;
    return position;
  }

  botTeleportLanding(impact: Point) {
    if (!this.teleportLanding(impact)) return;
    const { radius, halfSegment, maxSlopeDegrees } = characterConfig;
    const shape = new this.api.Capsule(halfSegment / unitsPerMeter, radius / unitsPerMeter);
    const surface = this.botSweep({ x: impact.x, y: impact.y - radius - halfSegment - 4 }, impact, shape);
    if (!surface || -surface.normalY < Math.cos(maxSlopeDegrees * Math.PI / 180)) return;
    const landing = surface.position;
    if (landing.x < radius || landing.x > this.width - radius || landing.y < radius + halfSegment ||
        this.characters.some((actor) => actor.blocksSpawn(landing.x, landing.y, radius))) return;
    return landing;
  }

  private teleport(owner: number, position: Point) {
    const actor = this.characters.find(({ colliderHandle }) => colliderHandle === owner);
    if (!actor?.enabled || !actor.visible) return;
    const landing = this.teleportLanding(position);
    if (!landing) return;
    const { halfSegment, radius, collisionOffset } = characterConfig;
    const clearance = radius + collisionOffset;
    const destination = this.overlapsSolid(landing.x, landing.y, halfSegment + clearance)
      ? this.terrain.separateCapsule(landing, Array.from(this.boundaries.values()).flatMap(({ edges }) => edges),
        halfSegment, clearance)
      : landing;
    const from = actor.position;
    actor.teleportTo(destination);
    this.emit({ type: 'teleport', from, to: destination });
  }

  protected overlapsSolid(x: number, y: number, radius: number) {
    const size = this.terrain.chunkSize;
    for (let row = Math.floor((y - radius) / size); row <= Math.floor((y + radius) / size); row++) {
      for (let column = Math.floor((x - radius) / size); column <= Math.floor((x + radius) / size); column++) {
        const chunk = this.terrain.solidChunk(column, row);
        if (!chunk) continue;
        const px = x * polygonScale, py = y * polygonScale;
        if (containsSolid(chunk, px, py)) return true;
        const boundary = this.boundaries.get(chunk);
        if (boundary?.edges.some((edge) => distanceSquared(edge, px, py) <= (radius * polygonScale) ** 2)) {
          return true;
        }
      }
    }
    return false;
  }

  private terrainToolContact(origin: Point, direction: Point, config: TerrainToolConfig) {
    return this.terrainToolSweep({ x: origin.x, y: origin.y - config.cutLift }, {
      x: origin.x + direction.x * config.cutLead,
      y: origin.y + direction.y * config.cutLead - config.cutLift,
    }, config.cutRadius);
  }

  private terrainToolSweep(from: Point, to: Point, radius: number) {
    const size = this.terrain.chunkSize;
    const sweep: Segment = [from.x * polygonScale, from.y * polygonScale, to.x * polygonScale, to.y * polygonScale];
    const radiusSquared = (radius * polygonScale) ** 2;
    for (let row = Math.floor((Math.min(from.y, to.y) - radius) / size);
      row <= Math.floor((Math.max(from.y, to.y) + radius) / size); row++) {
      for (let column = Math.floor((Math.min(from.x, to.x) - radius) / size);
        column <= Math.floor((Math.max(from.x, to.x) + radius) / size); column++) {
        const chunk = this.terrain.solidChunk(column, row);
        if (!chunk?.remaining.length) continue;
        if (containsSolid(chunk, sweep[0], sweep[1]) || containsSolid(chunk, sweep[2], sweep[3]) ||
            this.boundaries.get(chunk)?.edges.some((edge) => sweepTouchesEdge(sweep, edge, radiusSquared))) return true;
      }
    }
    return false;
  }

  private cutTerrainTool(run: TerrainToolRun, end: Point, start?: Point) {
    const { cutRadius: radius, cutArcTolerance: arcTolerance } = run.config;
    try {
      if (this.terrain.cutBatch([{ ...(start ?? end), to: end, radius, arcTolerance }])) {
        this.emit({ type: 'terrain-tool-dust', ...end, direction: run.direction.x > 0 ? 1 : -1 });
      }
      return true;
    } catch (error: unknown) {
      console.error('Не удалось прорезать грунт.', error);
      return false;
    }
  }

  private closeTerrainToolCut(run: TerrainToolRun) {
    const { cutFront, cutEnd } = run;
    run.cutFront = run.cutEnd = undefined;
    if (cutFront && cutEnd && cutFront !== cutEnd) this.cutTerrainTool(run, cutEnd, cutFront);
  }

  private terrainToolFooting(position: Point) {
    const { radius, halfSegment, groundProbeFractions, groundProbeInset, groundReach, maxSlopeDegrees } = characterConfig;
    const size = this.terrain.chunkSize;
    const minNormal = Math.cos(maxSlopeDegrees * Math.PI / 180);
    // Clipper can replace colliders during this very step. Read the current
    // contour so an old floor or a nearby ceiling cannot support the fighter.
    return groundProbeFractions.some((fraction) => {
      const x = position.x + radius * fraction;
      const foot = position.y + halfSegment + radius * Math.sqrt(1 - fraction ** 2);
      const top = foot - groundProbeInset, bottom = foot + groundReach;
      for (let row = Math.floor(top / size); row <= Math.floor(bottom / size); row++) {
        const chunk = this.terrain.solidChunk(Math.floor(x / size), row);
        if (!chunk) continue;
        const edges = this.boundaries.get(chunk)?.edges;
        const px = x * polygonScale;
        if (edges?.some(([ax, ay, bx, by]) => {
          const dx = bx - ax, dy = by - ay;
          if (dx <= 0 || px < ax || px > bx || dx < minNormal * Math.hypot(dx, dy)) return false;
          const y = (ay + (px - ax) * dy / dx) / polygonScale;
          return y >= top && y <= bottom;
        })) return true;
      }
      return false;
    });
  }

  private driveTerrainTool(run: TerrainToolRun, dt: number) {
    const { shooter, config, direction } = run;
    if (!shooter.canDriveTerrainTool ||
        (this.battle && !this.characters.some((actor) => actor !== shooter && actor.enabled))) return false;
    const origin = shooter.position;
    const move = config.speed * dt;
    const next = { x: origin.x + direction.x * move, y: origin.y + direction.y * move };
    const { radius, halfSegment, collisionOffset } = characterConfig;
    let tip = { x: next.x + direction.x * config.reach, y: next.y + direction.y * config.reach };
    const cutter = { x: next.x + direction.x * config.cutLead, y: next.y + direction.y * config.cutLead - config.cutLift };
    if (run.cutFront) {
      // Let the fighter settle onto the tunnel floor without making each
      // successive cut follow that drop. Reanchor after falling out of range.
      const axisY = run.cutFront.y + (cutter.x - run.cutFront.x) * direction.y / direction.x;
      if (Math.abs(cutter.y - axisY) <= config.cutRadius - radius - halfSegment) cutter.y = axisY;
      else this.closeTerrainToolCut(run);
    }
    const cutFront = run.cutFront;
    const start = cutFront ?? { x: origin.x, y: origin.y - config.cutLift };
    const contact = this.terrainToolSweep(start, cutter, config.cutRadius);
    let advancing = false;
    if (!contact || next.x < radius || next.x > this.width - radius ||
        next.y < radius + halfSegment || next.y > this.height - radius - halfSegment) {
      this.closeTerrainToolCut(run);
    } else {
      run.cutEnd = cutter;
      const diskContact = this.overlapsSolid(cutter.x, cutter.y, config.cutRadius);
      if (!cutFront || !diskContact || Math.hypot(cutter.x - cutFront.x, cutter.y - cutFront.y) >= config.cutStride) {
        const front = config.cutRadius - config.contactRadius;
        const deepContact = this.overlapsSolid(cutter.x + direction.x * front,
          cutter.y + direction.y * front, config.contactRadius);
        // Round stamps keep the usual marks within solid terrain. At a rim
        // sweep the full width between stamps to remove the remaining lips.
        if (!this.cutTerrainTool(run, cutter, cutFront && deepContact && diskContact ? undefined : start)) return false;
        run.cutFront = cutter;
      }
      // Three slightly wider disks cover the capsule, including the gaps
      // between their centers. Check the actual polygons committed by Clipper.
      const clearance = Math.hypot(radius, halfSegment / 2) + collisionOffset;
      advancing = this.terrainToolFooting(next) && ![-halfSegment, 0, halfSegment].some((offset) =>
        this.overlapsSolid(next.x, next.y + offset, clearance));
    }
    if (advancing) {
      shooter.driveThroughTerrain(next);
    } else {
      const position = shooter.moveWithTerrainTool(direction.x * config.speed, dt);
      tip = { x: position.x + direction.x * config.reach, y: position.y + direction.y * config.reach };
    }

    if (this.overlapsSolid(tip.x, tip.y, 0)) return true;
    const reach = config.hitRadius + radius;
    for (const [slot, target] of this.characters.entries()) {
      if (target === shooter || !target.enabled || !target.visible || run.elapsed < (run.nextHit.get(target) ?? 0)) continue;
      const contact = {
        x: target.position.x,
        y: Math.max(target.position.y - halfSegment, Math.min(tip.y, target.position.y + halfSegment)),
      };
      if (Math.hypot(contact.x - tip.x, contact.y - tip.y) > reach || this.terrainHit(tip, contact)) continue;
      run.nextHit.set(target, run.elapsed + config.hitInterval);
      this.battle?.directHit(slot, config.damage);
      if (target.enabled) target.applyBlast(direction.x * config.impulseSpeed, -config.impulseSpeed / 3);
    }
    return true;
  }

  fixedStep(readInput: () => CharacterCommand) {
    if (this.battle?.finished) return;
    const botInput = this.battle?.botInput?.(timestep);
    const commandInput = () => {
      const input = botInput ?? readInput();
      return this.battle && !this.command({ type: 'MOVE', ...input }) ? idleCommand : input;
    };
    const droveTool = this.weapon.drives(this.character);
    // The running tool schedules either a cut advance or movement under gravity.
    if (droveTool) this.weapon.beforeStep(timestep, this.character, this.battle?.wind ?? 0);
    for (const character of this.characters) {
      if (this.weapon.drives(character)) continue;
      character.beforeStep(timestep, character === this.character ? commandInput : noInput);
    }
    if (!droveTool) this.weapon.beforeStep(timestep, this.character, this.battle?.wind ?? 0);
    this.weapon.projectiles.step();
    for (const character of this.characters) character.afterStep(timestep);
    this.afterPhysicsStep();
    this.weapon.projectiles.resolve(timestep);
    this.battle?.step(timestep, this.weapon.projectiles.count,
      this.characters.some((character) => character.moving));
    this.weapon.finishExpiredTool();
  }

  protected afterPhysicsStep() {}

  dispose() {
    this.unsubscribe();
    this.weapon.dispose();
    this.resetExtras();
    for (const character of this.characters) character.dispose();
    this.characters.length = 0;
    this.world.free();
    this.boundaries.clear();
  }
}
