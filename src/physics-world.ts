import type { EmitCue } from './presentation-cue';
import type { BattleAction } from './battle/battle-manager';
import type { BattlePort } from './battle-port';
import { chooseDuelSpawns } from './battle/duel-spawn';
import type { SpawnPosition } from './battle/duel-spawn';
import mapConfig from './assets/geometry-map/map_config.json';
import { characterConfig } from './character-config';
import { Container, Graphics } from 'pixi.js';
import type * as Rapier from '@dimforge/rapier2d-compat';
import type { DestructibleTerrain, SolidChunk, TerrainChange } from './destructible-terrain';
import { containsSolid, exposedEdges } from './terrain-boundary';
import type { Segment } from './terrain-boundary';
import { polygonScale } from './terrain-polygons';

import { CharacterController } from './character-controller';
import { loadCharacterArt } from './character-renderer';
import type { CharacterArt } from './character-renderer';
import type { CharacterCommand } from './character-controller';
import { unitsPerMeter } from './physics-units';
import { ExplosionSystem } from './explosion-system';
import type { ExplosionTarget } from './explosion-system';
import { ProjectileManager } from './projectile-manager';
import { loadWeaponArt } from './weapon-art';
import type { WeaponArt } from './weapon-art';
import type { Point } from './weapon-config';
import { WeaponController } from './weapon-controller';
const polygonUnitsPerMeter = polygonScale * unitsPerMeter;
const timestep = 1 / 60;
const maxSubsteps = 4;
const bodyLimit = 64;
export const characterCounts = [1, 4, 8, 16] as const;
export type CharacterCount = typeof characterCounts[number];
const idleCommand: CharacterCommand = { direction: 0 };
const noInput = () => idleCommand;
const friction = 0.7;

export type TestShape = 'circle' | 'box' | 'capsule';

const shapes = {
  circle: { halfWidth: 11, halfHeight: 11, radius: 11, clearance: 11 },
  box: { halfWidth: 13, halfHeight: 9, radius: 0, clearance: Math.hypot(13, 9) },
  capsule: { halfWidth: 8, halfHeight: 17, radius: 8, clearance: 17 },
} satisfies Record<TestShape, { halfWidth: number; halfHeight: number; radius: number; clearance: number }>;

interface Pose { x: number; y: number; angle: number }

interface TestBody {
  rigid: Rapier.RigidBody;
  visual: Container;
  outline: Graphics;
  radius: number;
  previous: Pose;
  current: Pose;
}

interface Boundary {
  edges: Segment[];
  collider: Rapier.Collider;
}

export interface PhysicsStats {
  stepMs: number;
  bodies: number;
  colliders: number;
  active: number;
  sleeping: number;
  terrainMs: number;
  changedChunks: number;
  differenceMs: number;
  triangulationMs: number;
  projectiles: number;
  explosionMs: number;
}

function sameEdges(a: Segment[], b: Segment[]) {
  return a.length === b.length && a.every((edge, i) => edge.every((value, j) => value === b[i][j]));
}

function distanceSquared([ax, ay, bx, by]: Segment, x: number, y: number) {
  const dx = bx - ax, dy = by - ay;
  const t = Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
  return (x - ax - t * dx) ** 2 + (y - ay - t * dy) ** 2;
}

function drawShape(graphics: Graphics, kind: TestShape) {
  const { halfWidth: w, halfHeight: h, radius } = shapes[kind];
  if (kind === 'circle') graphics.circle(0, 0, radius);
  else if (kind === 'box') graphics.rect(-w, -h, w * 2, h * 2);
  else graphics.roundRect(-w, -h, w * 2, h * 2, radius);
  return graphics;
}

export class PhysicsWorld {
  private readonly characters: CharacterController[] = [];
  private activeIndex = 0;
  private battle?: BattlePort;
  readonly weapon: WeaponController;

  get character() { return this.characters[this.activeIndex]; }
  private readonly world: Rapier.World;
  private readonly layer = new Container({ label: 'physics', eventMode: 'none' });
  private readonly characterLayer = new Container({ label: 'fighters' });
  private readonly outlines = new Graphics({ label: 'terrain-collider-overlay' });
  private readonly boundaries = new Map<SolidChunk, Boundary>();
  private readonly bodies = new Set<TestBody>();
  private readonly unsubscribe: () => void;
  private accumulator = 0;
  private lastFrame?: number;
  private debug = false;
  private stepMs = 0;
  private terrainMs = 0;
  private terrainRevision = 0;
  private changedChunks = 0;
  private differenceMs = 0;
  private triangulationMs = 0;

  static async load(scene: Container, terrain: DestructibleTerrain, width: number, height: number, emit: EmitCue) {
    const api = await import('@dimforge/rapier2d-compat');
    await api.init();
    const art = await loadCharacterArt();
    try {
      const weaponArt = await loadWeaponArt();
      return new PhysicsWorld(api, scene, terrain, width, height, art, weaponArt, emit);
    } catch (error) {
      art.dispose();
      throw error;
    }
  }

  private constructor(
    private readonly api: typeof Rapier,
    scene: Container,
    private readonly terrain: DestructibleTerrain,
    private readonly width: number,
    private readonly height: number,
    private readonly art: CharacterArt,
    weaponArt: WeaponArt,
    private readonly emit: EmitCue,
  ) {
    this.world = new api.World({ x: 0, y: 9.81 });
    this.world.timestep = timestep;
    this.world.maxCcdSubsteps = 2;
    const explosions = new ExplosionSystem(terrain, () => this.explosionTargets(),
      (id, position, config) => this.battle?.explosion(id, position, config), emit);
    const projectiles = new ProjectileManager(api, this.world, this.layer, weaponArt, explosions, width, height, emit);
    this.weapon = new WeaponController(weaponArt, projectiles, explosions, this.layer, (action) => this.command(action));
    this.layer.addChild(this.characterLayer);
    try {
      const start = performance.now();
      for (const chunk of terrain.solidChunks()) this.updateBoundary(chunk);
      this.terrainMs = performance.now() - start;
      this.setCharacterCount(1);
    } catch (error) {
      this.weapon.dispose();
      this.world.free();
      this.layer.destroy({ children: true });
      this.outlines.destroy();
      throw error;
    }
    this.outlines.visible = false;
    this.layer.addChildAt(this.outlines, 0);
    scene.addChild(this.layer);
    this.unsubscribe = terrain.onChange((change) => this.updateTerrain(change));
  }

  setCharacterCount(count: CharacterCount) {
    if (!this.battle) this.resizeRoster(count);
  }

  resetScenario(count: number, battle?: BattlePort) {
    this.weapon.reset();
    this.clearBodies();
    this.resizeRoster(0);
    this.battle = battle;
    this.terrain.reset();
    this.resetClock();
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
    const result = this.botSweep(from, to, new this.api.Ball(radius / unitsPerMeter));
    return result?.position;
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
      normalY: hit.normal1.y,
    };
  }

  fighterAt(slot: number) { return this.characters[slot]; }
  command(action: BattleAction) { return this.battle?.command(action) ?? true; }

  private resizeRoster(count: number) {
    this.weapon.detach();
    if (this.activeIndex >= count) this.activeIndex = 0;
    while (this.characters.length > count) this.characters.pop()!.dispose();
    while (this.characters.length < count) {
      const index = this.characters.length;
      const character = new CharacterController(this.api, this.world, this.width, this.height,
        (x, y, radius) => this.overlapsSolid(x, y, radius), this.art, index, (x, y) =>
          this.characters.some((other, i) => i !== index && other.blocksSpawn(x, y, 10)),
        (collider) => !this.weapon.projectiles.ignores(collider), () => {
          if (!this.battle) return false;
          this.battle.fall(index);
          return true;
        }, this.emit);
      character.setDebug(this.debug);
      this.characters.push(character);
      this.characterLayer.addChild(character.view);
    }
    if (this.character) this.bringActiveCharacterToFront();
  }

  private bringActiveCharacterToFront() {
    this.characterLayer.setChildIndex(this.character.view, this.characterLayer.children.length - 1);
  }

  selectCharacter(index: number) {
    if (Number.isInteger(index) && index >= 0 && index < this.characters.length && index !== this.activeIndex) {
      this.weapon.detach();
      this.activeIndex = index;
      this.bringActiveCharacterToFront();
    }
  }

  private *explosionTargets(): Iterable<ExplosionTarget> {
    for (const character of this.characters) {
      if (character.view.visible) {
        yield { position: character.position, accelerate: (x, y) => character.applyBlast(x, y) };
      }
    }
    for (const { rigid } of this.bodies) {
      const position = rigid.translation();
      yield {
        position: { x: position.x * unitsPerMeter, y: position.y * unitsPerMeter },
        accelerate(x, y) {
          const mass = rigid.mass();
          rigid.applyImpulse({ x: x * mass / unitsPerMeter, y: y * mass / unitsPerMeter }, true);
        },
      };
    }
  }

  characterStats() {
    const count = this.characters.length;
    return { count, active: this.activeIndex, vertices: this.art.vertices * count,
      triangles: this.art.triangles * count, ...this.character.stats() };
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

  private updateTerrain(change: TerrainChange) {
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

    const size = this.terrain.chunkSize;
    for (const body of this.bodies) {
      const translation = body.rigid.translation();
      const x = translation.x * unitsPerMeter, y = translation.y * unitsPerMeter;
      if (!change.chunks.some(({ column, row }) =>
        x + body.radius >= column * size && x - body.radius <= (column + 1) * size &&
        y + body.radius >= row * size && y - body.radius <= (row + 1) * size,
      )) continue;
      if (change.restored && change.chunks.some((chunk) =>
        containsSolid(chunk, x * polygonScale, y * polygonScale),
      )) this.removeBody(body);
      else body.rigid.wakeUp();
    }
    this.changedChunks = change.chunks.length;
    this.differenceMs = change.differenceMs;
    this.triangulationMs = change.triangulationMs;
    if (this.debug) this.drawOutlines();
  }

  private overlapsSolid(x: number, y: number, radius: number) {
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

  spawn(kind: TestShape, x: number, y: number): string | undefined {
    if (x < 0 || x > this.width || y < 0 || y > this.height) return 'Выберите точку внутри карты.';
    if (this.bodies.size >= bodyLimit) return `Достигнут лимит тестовых тел (${bodyLimit}).`;
    const { halfWidth, halfHeight, radius, clearance } = shapes[kind];
    if (this.characters.some((character) => character.blocksSpawn(x, y, clearance))) return 'В этой точке находится персонаж.';
    if (this.overlapsSolid(x, y, clearance)) return 'Выберите свободное место над грунтом или в вырезе.';
    const collider = kind === 'circle' ? this.api.ColliderDesc.ball(radius / unitsPerMeter)
      : kind === 'box' ? this.api.ColliderDesc.cuboid(halfWidth / unitsPerMeter, halfHeight / unitsPerMeter)
      : this.api.ColliderDesc.capsule((halfHeight - radius) / unitsPerMeter, radius / unitsPerMeter);
    const current = { x: x / unitsPerMeter, y: y / unitsPerMeter, angle: 0 };
    for (const body of this.bodies) {
      const pose = body.current;
      if (Math.hypot(current.x - pose.x, current.y - pose.y) * unitsPerMeter < clearance + body.radius) {
        return 'В этой точке уже есть тестовое тело.';
      }
    }
    const rigid = this.world.createRigidBody(this.api.RigidBodyDesc.dynamic()
      .setTranslation(current.x, current.y).setCcdEnabled(true));
    try {
      this.world.createCollider(collider.setFriction(friction).setRestitution(0.3)
        .setRestitutionCombineRule(this.api.CoefficientCombineRule.Max), rigid);
    } catch (error) {
      this.world.removeRigidBody(rigid);
      throw error;
    }
    const visual = new Container();
    visual.addChild(drawShape(new Graphics(), kind).fill({ color: 0x73d3ff }).stroke({ color: 0x234158, width: 1 }));
    visual.position.set(x, y);
    const outline = drawShape(new Graphics(), kind).stroke({ color: 0xffe88d, width: 1.5 });
    outline.visible = this.debug;
    visual.addChild(outline);
    this.layer.addChild(visual);
    this.bodies.add({ rigid, visual, outline, radius: clearance, previous: { ...current }, current });
  }

  frame(now: number, readInput: () => CharacterCommand) {
    const delta = this.lastFrame === undefined ? 0 : (now - this.lastFrame) / 1000;
    this.lastFrame = now;
    this.accumulator = Math.min(this.accumulator + delta, timestep * maxSubsteps);
    let steps = 0, elapsed = 0;
    while (steps < maxSubsteps && this.accumulator >= timestep && !this.battle?.finished) {
      const start = performance.now();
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
      elapsed += performance.now() - start;
      this.accumulator -= timestep;
      steps++;
      for (const body of this.bodies) {
        const { x, y } = body.rigid.translation();
        if (x * unitsPerMeter < -128 || x * unitsPerMeter > this.width + 128 ||
          y * unitsPerMeter > this.height + 128) {
          this.removeBody(body);
          continue;
        }
        Object.assign(body.previous, body.current);
        body.current.x = x;
        body.current.y = y;
        body.current.angle = body.rigid.rotation();
      }
      this.weapon.projectiles.resolve(timestep);
      if (this.battle) {
        this.battle.step(timestep, this.weapon.projectiles.count,
          this.characters.some((character) => character.moving));
      }
    }
    if (steps) this.stepMs = elapsed / steps;
    const alpha = this.battle?.finished ? 1 : this.accumulator / timestep;
    this.weapon.mount(this.character, this.battle?.canAct ?? true);
    for (const character of this.characters) {
      character.render(alpha, Math.min(delta, 0.1), timestep, character === this.character);
    }
    this.weapon.render(this.character, alpha);
    for (const { previous, current, visual } of this.bodies) {
      visual.position.set(
        (previous.x + (current.x - previous.x) * alpha) * unitsPerMeter,
        (previous.y + (current.y - previous.y) * alpha) * unitsPerMeter,
      );
      const angle = current.angle - previous.angle;
      visual.rotation = previous.angle + Math.atan2(Math.sin(angle), Math.cos(angle)) * alpha;
    }
  }

  resetClock() {
    this.lastFrame = undefined;
    this.accumulator = 0;
    this.weapon.projectiles.resetInterpolation();
    for (const character of this.characters) character.resetInterpolation();
    for (const body of this.bodies) Object.assign(body.previous, body.current);
  }

  private removeBody(body: TestBody) {
    this.world.removeRigidBody(body.rigid);
    body.visual.destroy({ children: true });
    this.bodies.delete(body);
  }

  clearBodies() {
    for (const body of this.bodies) this.removeBody(body);
  }

  setDebug(enabled: boolean) {
    this.debug = enabled;
    for (const character of this.characters) character.setDebug(enabled);
    this.outlines.visible = enabled;
    if (enabled) this.drawOutlines();
    else this.outlines.clear();
    for (const { outline } of this.bodies) outline.visible = enabled;
  }

  private drawOutlines() {
    this.outlines.clear();
    for (const { edges } of this.boundaries.values()) {
      for (const [ax, ay, bx, by] of edges) {
        this.outlines.moveTo(ax / polygonScale, ay / polygonScale).lineTo(bx / polygonScale, by / polygonScale);
      }
    }
    this.outlines.stroke({ color: 0x72f7a3, width: 1.25, alpha: 0.9 });
  }

  stats(): PhysicsStats {
    let sleeping = 0;
    for (const { rigid } of this.bodies) if (rigid.isSleeping()) sleeping++;
    return { stepMs: this.stepMs, bodies: this.world.bodies.len(), colliders: this.world.colliders.len(),
      active: this.bodies.size - sleeping + this.characters.filter((character) => character.enabled).length, sleeping, terrainMs: this.terrainMs, changedChunks: this.changedChunks,
      differenceMs: this.differenceMs, triangulationMs: this.triangulationMs, ...this.weapon.stats() };
  }

  dispose() {
    this.unsubscribe();
    this.weapon.dispose();
    this.clearBodies();
    for (const character of this.characters) character.dispose();
    this.characters.length = 0;
    this.art.dispose();
    this.layer.destroy({ children: true });
    this.world.free();
    this.boundaries.clear();
  }
}
