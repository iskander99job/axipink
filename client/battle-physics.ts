import type { EmitCue } from '../shared/game/battle/presentation-cue';
import type { BattleAction } from '../shared/game/battle/battle-manager';
import type { BattlePort } from './battle-port';
import { chooseDuelSpawns } from '../shared/game/battle/duel-spawn';
import type { SpawnPosition } from '../shared/game/battle/duel-spawn';
import type { MapConfig } from '../shared/game/maps/maps';
import { characterConfig } from '../shared/game/character/character-config';
import type * as Rapier from '@dimforge/rapier2d-compat';
import type { TerrainState, TerrainChange } from '../shared/game/terrain/terrain-state';
import { TerrainColliders } from '../shared/game/terrain/terrain-colliders';

import { CharacterController } from '../shared/game/character/character-controller';
import type { CharacterCommand } from '../shared/game/character/character-controller';
import { createMovementWorld, timestep, unitsPerMeter } from '../shared/game/physics/physics-units';
import { ExplosionSystem } from '../shared/game/weapons/explosion-system';
import type { ExplosionTarget } from '../shared/game/weapons/explosion-system';
import { ProjectileManager } from '../shared/game/weapons/projectile-manager';
import { defaultWeapon } from '../shared/game/weapons/weapon-config';
import { initialAimAngle } from '../shared/game/weapons/aim-controller';
import type { Point, WeaponConfig } from '../shared/game/weapons/weapon-config';
import type { WeaponId, WeaponLevels } from '../shared/game/weapons/weapon-types';
import { WeaponController } from '../shared/game/weapons/weapon-controller';

const idleCommand: CharacterCommand = { direction: 0 };
const noInput = () => idleCommand;

export class BattlePhysics<Actor extends CharacterController = CharacterController> {
  protected readonly characters: Actor[] = [];
  protected activeIndex = 0;
  private loadouts: readonly WeaponLevels[] = [];
  private teleportStock: number[] = [];
  private readonly selectedWeapons: WeaponId[] = [];
  private readonly aimAngles: number[] = [];
  protected battle?: BattlePort;
  readonly weapon: WeaponController;
  protected readonly world: Rapier.World;
  private readonly terrainColliders: TerrainColliders;
  private readonly unsubscribe: () => void;
  private terrainRevision = 0;
  protected readonly width: number;
  protected readonly height: number;
  private readonly spawnColumns: readonly number[];

  get character() { return this.characters[this.activeIndex]; }

  constructor(
    protected readonly api: typeof Rapier,
    protected readonly terrain: TerrainState,
    private readonly mapConfig: MapConfig,
    private readonly emit: EmitCue,
    private readonly createActor: (...args: ConstructorParameters<typeof CharacterController>) => Actor,
    recoil?: (actor: CharacterController, held: WeaponConfig['held']) => void,
  ) {
    const { worldWidth: width, worldHeight: height, spawnPoints } = mapConfig;
    this.width = width;
    this.height = height;
    this.spawnColumns = spawnPoints.map(({ x }) => x);
    this.world = createMovementWorld(api);
    this.terrainColliders = new TerrainColliders(api, this.world, terrain);
    const explosions = new ExplosionSystem(terrain, () => this.explosionTargets(),
      (id, position, config) => this.battle?.explosion(id, position, config), emit);
    const projectiles = new ProjectileManager(api, this.world, explosions, width, height, mapConfig.waterY, emit,
      (handle) => !!this.characters.find((actor) => actor.colliderHandle === handle)?.enabled,
      (handle, damage, horizontal, lift, airLiftLimit) => {
        const slot = this.characters.findIndex(actor => actor.colliderHandle === handle && actor.enabled);
        if (slot < 0) return;
        this.battle?.hit(slot, damage);
        if (this.characters[slot].enabled) this.characters[slot].applyUziHit(horizontal, lift, airLiftLimit);
      },
      (handle, position, radius) => this.teleportCharacter(handle, position, radius));
    this.weapon = new WeaponController(projectiles, (action) =>
      (action.type !== 'THROW_TELEPORT' || this.teleportRemainingAt(this.activeIndex) > 0) && this.command(action),
      (config) => {
        if (config.projectile.mode !== 'teleport') return;
        const remaining = this.teleportRemainingAt(this.activeIndex) - 1;
        this.teleportStock[this.activeIndex] = remaining;
        if (remaining > 0) return;
        this.selectedWeapons[this.activeIndex] = defaultWeapon;
        this.weapon.select(defaultWeapon, this.loadouts[this.activeIndex]?.bazooka);
      }, recoil);
    try {
      this.terrainColliders.build();
    } catch (error) {
      this.weapon.dispose();
      this.world.free();
      throw error;
    }
    this.unsubscribe = terrain.onChange((change) => this.updateTerrain(change));
  }

  protected setCharacterCount(count: number) {
    if (!this.battle) this.resizeRoster(count);
  }

  setLoadouts(loadouts: readonly WeaponLevels[], teleportStock: readonly number[]) {
    this.loadouts = loadouts;
    this.teleportStock = [...teleportStock];
    const selected = this.selectedWeaponAt(this.activeIndex);
    this.weapon.select(selected, loadouts[this.activeIndex]?.[selected]);
  }

  teleportRemainingAt(slot: number) {
    return this.teleportStock[slot] ?? 0;
  }

  get weaponLocked() { return this.weapon.projectiles.teleportInFlight; }

  selectedWeaponAt(slot: number) {
    return this.selectedWeapons[slot] ?? defaultWeapon;
  }

  aimAngleAt(slot: number) {
    return slot === this.activeIndex ? this.weapon.aim.angle : this.aimAngles[slot] ?? initialAimAngle;
  }

  equipWeapon(id: WeaponId) {
    const level = this.loadouts[this.activeIndex]?.[id] ?? (id === defaultWeapon ? 1 : undefined);
    if (!level || (id === 'teleport_grenade' && !this.teleportRemainingAt(this.activeIndex)) ||
        this.weaponLocked || this.weapon.attackPending || !this.command({ type: 'EQUIP', weapon: id })) return false;
    const changed = this.weapon.selected.id !== id;
    this.selectedWeapons[this.activeIndex] = id;
    this.weapon.select(id, level);
    if (changed) this.emit({ type: 'weapon-switch', slot: this.activeIndex });
    return true;
  }

  resetScenario(count: number, battle?: BattlePort, random = Math.random) {
    this.weapon.reset();
    this.loadouts = [];
    this.teleportStock = [];
    this.selectedWeapons.length = 0;
    this.aimAngles.length = 0;
    this.resizeRoster(0);
    this.battle = battle;
    this.terrain.reset();

    // Refresh Rapier's queries after rebuilding terrain and before adding the fighters.
    if (battle && count === 2) this.world.step();
    const spawns = battle && count === 2 ? this.planDuelSpawns(random) : undefined;
    this.resizeRoster(count);
    spawns?.forEach((spawn, slot) => this.characters[slot].spawnAt(spawn, spawn.facing));
  }

  private planDuelSpawns(random: () => number) {
    const { radius, halfSegment, spawnClearance, collisionOffset, groundReach, maxSlopeDegrees } = characterConfig;
    const height = halfSegment + radius;
    const { waterY } = this.mapConfig;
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
      const feetY = centerY + height;
      if (feetY > this.height || (waterY !== undefined && feetY + collisionOffset >= waterY) ||
        this.overlapsSolid(x, centerY, 0) ||
        this.world.intersectionWithShape(center, 0, shape, flags)) return;
      return { x, y: centerY };
    };

    return chooseDuelSpawns(this.mapConfig.spawnPoints, this.width, resolve, (left, right) =>
      Math.hypot(right.x - left.x, Math.max(0, Math.abs(right.y - left.y) - 2 * halfSegment)) >
        2 * radius + collisionOffset, random);
  }

  private teleportCharacter(handle: number, { x, y }: Point, projectileRadius: number) {
    const actor = this.characters.find((fighter) => fighter.colliderHandle === handle);
    if (!actor?.enabled || !actor.visible) return;
    const { radius, halfSegment, collisionOffset, groundReach, maxSlopeDegrees } = characterConfig;
    const height = radius + halfSegment;
    const { waterY } = this.mapConfig;
    const shape = new this.api.Capsule(halfSegment / unitsPerMeter, radius / unitsPerMeter);
    const flags = this.api.QueryFilterFlags.EXCLUDE_SENSORS;
    const terrainFlags = this.api.QueryFilterFlags.ONLY_FIXED | flags;
    const maxSlope = maxSlopeDegrees * Math.PI / 180;
    const minGroundNormal = Math.cos(maxSlope);
    const risePerUnit = Math.tan(maxSlope);
    const origin = { x, y };
    const positionAt = (offset: number) => {
      const candidateX = x + offset;
      if (candidateX < radius || candidateX > this.width - radius) return;

      // Allow the surface to rise or fall over the horizontal search distance.
      const rise = Math.abs(offset) * risePerUnit;
      for (const lift of rise ? [0, rise] : [0]) {
        const start = { x: candidateX / unitsPerMeter, y: (y - height - collisionOffset - lift) / unitsPerMeter };
        const hit = this.world.castShape(start, 0, { x: 0, y: 1 }, shape, collisionOffset / unitsPerMeter,
          (projectileRadius + groundReach + collisionOffset + rise + lift) / unitsPerMeter, false, terrainFlags);
        if (!hit || -hit.normal1.y < minGroundNormal) continue;

        const center = { x: start.x, y: start.y + hit.time_of_impact };
        const centerY = center.y * unitsPerMeter;
        const feetY = centerY + height;
        if (centerY < height || feetY > this.height || (waterY !== undefined && feetY + collisionOffset >= waterY) ||
            this.overlapsSolid(candidateX, centerY, 0) ||
            this.world.intersectionWithShape(center, 0, shape, flags, undefined, undefined, undefined,
              (collider) => collider.handle !== handle && !this.weapon.projectiles.ignores(collider))) continue;

        // A clear landing on the far side of a wall is outside the grenade's reach.
        if (offset && this.terrainHit(origin, { x: candidateX, y: centerY + halfSegment })) continue;
        return { x: candidateX, y: centerY };
      }
    };

    let destination = positionAt(0);
    for (let distance = 1; !destination && distance <= 14; distance++) {
      destination = positionAt(-distance) ?? positionAt(distance);
    }
    if (!destination) return;
    const from = { ...actor.position };
    actor.teleportTo(destination);
    this.emit({ type: 'teleport', ...destination, from });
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

  protected resizeRoster(count: number) {
    this.weapon.detach();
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
        }, this.emit, this.spawnColumns, this.mapConfig.waterY);
      this.characters.push(character);
      this.actorAdded(character);
    }
    if (this.character) this.bringActiveCharacterToFront();
  }

  protected bringActiveCharacterToFront() {}
  protected actorAdded(_actor: Actor) {}

  selectCharacter(index: number) {
    if (Number.isInteger(index) && index >= 0 && index < this.characters.length) {
      const changed = index !== this.activeIndex;
      const angle = this.aimAngleAt(index);
      if (changed) this.aimAngles[this.activeIndex] = this.weapon.aim.angle;
      this.activeIndex = index;
      const selected = this.selectedWeaponAt(index);
      this.weapon.select(selected, this.loadouts[index]?.[selected]);
      this.weapon.aim.setAngle(angle);
      if (changed) this.bringActiveCharacterToFront();
    }
  }

  protected *explosionTargets(): Iterable<ExplosionTarget> {
    for (const character of this.characters) {
      if (character.visible) {
        yield { position: character.position, accelerate: (x, y) => character.applyBlast(x, y) };
      }
    }
  }

  protected updateTerrain(change: TerrainChange) {
    this.terrainRevision++;
    this.terrainColliders.update(change);
    for (const character of this.characters) character.terrainChanged(change.restored);
  }

  protected overlapsSolid(x: number, y: number, radius: number) {
    return this.terrainColliders.overlapsSolid(x, y, radius);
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
    this.weapon.projectiles.resolve(timestep);
    this.battle?.step(timestep, this.weapon.projectiles.count,
      this.characters.some((character) => character.moving));
  }

  dispose() {
    this.unsubscribe();
    this.weapon.dispose();
    for (const character of this.characters) character.dispose();
    this.characters.length = 0;
    this.world.free();
    this.terrainColliders.boundaries.clear();
  }
}
