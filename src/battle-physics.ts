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
import { unitsPerMeter } from './physics-units';
import { ExplosionSystem } from './explosion-system';
import type { ExplosionTarget } from './explosion-system';
import { ProjectileManager } from './projectile-manager';
import type { HitscanConfig, Point, WeaponConfig } from './weapon-config';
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
  const t = Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
  return (x - ax - t * dx) ** 2 + (y - ay - t * dy) ** 2;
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
      (shooter, muzzle, direction, config) => this.fireHitscan(shooter, muzzle, direction, config), recoil);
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

  resetScenario(count: number, battle?: BattlePort) {
    this.weapon.reset();
    this.resetExtras();
    this.resizeRoster(0);
    this.battle = battle;
    this.terrain.reset();

    // Refresh Rapier's queries after rebuilding terrain and before adding the fighters.
    if (battle && count === 2) this.world.step();
    const spawns = battle && count === 2 ? this.planDuelSpawns() : undefined;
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
    const flags = this.api.QueryFilterFlags.EXCLUDE_SENSORS | this.api.QueryFilterFlags.EXCLUDE_DYNAMIC;
    const hit = this.world.castRay(ray, 1, true, flags, undefined, undefined, undefined,
      (collider) => collider.handle !== shooter.colliderHandle && !this.weapon.projectiles.ignores(collider));
    if (!hit) return;
    const { x, y } = ray.pointAt(hit.timeOfImpact);
    return { collider: hit.collider, position: { x: x * unitsPerMeter, y: y * unitsPerMeter } };
  }

  private traceHitscan(shooter: CharacterController, muzzle: Point, direction: Point, range: number) {
    const end = { x: muzzle.x + direction.x * range, y: muzzle.y + direction.y * range };
    // A barrel that extends into or through a wall still hits the near face.
    const obstruction = this.terrainHit(shooter.position, muzzle);
    if (obstruction) return { from: shooter.position, to: obstruction, impact: true };
    const hit = this.hitscanRay(shooter, muzzle, end);
    return { from: muzzle, to: hit?.position ?? end, impact: !!hit, target: hit?.collider.handle };
  }

  hitscanTarget(shooter: CharacterController, held: WeaponConfig['held'], config: HitscanConfig, angle: number, facing: number) {
    const { muzzle, direction } = shooter.weaponRay(held, angle, facing);
    const origin = { x: shooter.position.x + muzzle.x, y: shooter.position.y + muzzle.y };
    return this.traceHitscan(shooter, origin, direction, config.range).target;
  }

  private fireHitscan(shooter: CharacterController, muzzle: Point, direction: Point, config: HitscanConfig) {
    const { from, to, impact, target } = this.traceHitscan(shooter, muzzle, direction, config.range);
    this.emit({ type: 'shotgun-shot', from, to, angle: Math.atan2(direction.y, direction.x),
      slot: this.characters.findIndex((actor) => actor === shooter) });
    if (!impact) return;
    this.terrain.cut(to.x, to.y, config.cutRadius);
    const slot = this.characters.findIndex(({ colliderHandle }) => colliderHandle === target);
    if (slot < 0) return;
    this.characters[slot].applyBlast(direction.x * config.impulseSpeed, Math.min(-48, direction.y * config.impulseSpeed));
    this.battle?.directHit(slot, config.damage);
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
    const actor = this.character;
    const { x, y } = actor.position;
    const { radius, halfSegment, stepHeight, groundReach } = characterConfig;
    const feet = y + radius + halfSegment;
    const ahead = x + direction * (radius + 5);
    if (!actor.onGround || ahead < radius || ahead > this.width - radius) return false;
    for (const level of [y - halfSegment, y, feet - stepHeight - 1]) {
      if (this.terrainHit({ x, y: level }, { x: ahead, y: level })) return false;
    }
    return [ahead, ahead + direction * 4].every((probeX) => {
      const from = { x: probeX, y: feet - stepHeight - 1 };
      const to = { x: probeX, y: Math.min(this.height, feet + groundReach + stepHeight) };
      return probeX >= radius && probeX <= this.width - radius && to.y > from.y &&
        this.terrainHit(from, to) !== undefined;
    });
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
      for (let step = 0; step < walkSteps; step++) {
        const next = { x: position.x + direction * 16, y: position.y - config.stepHeight };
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

  fixedStep(readInput: () => CharacterCommand) {
    if (this.battle?.finished) return;
    const botInput = this.battle?.botInput?.(timestep);
    const commandInput = () => {
      const input = botInput ?? readInput();
      return this.battle && !this.command({ type: 'MOVE', ...input }) ? idleCommand : input;
    };
    for (const character of this.characters) {
      character.beforeStep(timestep, character === this.character ? commandInput : noInput);
    }
    this.weapon.beforeStep(timestep, this.character, this.battle?.wind ?? 0);
    this.weapon.projectiles.step();
    for (const character of this.characters) character.afterStep(timestep);
    this.afterPhysicsStep();
    this.weapon.projectiles.resolve(timestep);
    this.battle?.step(timestep, this.weapon.projectiles.count,
      this.characters.some((character) => character.moving));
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
