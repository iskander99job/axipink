import type * as Rapier from '@dimforge/rapier2d-compat';
import { CharacterController } from '../character-controller';
import type { CharacterCommand, MovementState } from '../character-controller';
import type { MapConfig } from '../maps';
import { createMovementWorld, timestep } from '../physics-units';
import { TerrainColliders } from '../terrain-colliders';
import type { TerrainState } from '../terrain-state';
import type { PendingMove } from './input-history';
import { movementInputLifetimeTicks } from './protocol';
import type { BattleSnapshot, MovementPredictionSeed } from './protocol';

const historyLimit = 256;
const queueLimit = 256;
const maxSteps = 4;
const stepMs = timestep * 1000;
const idle: CharacterCommand = { direction: 0 };

interface PredictedTick {
  tick: number;
  inputSeq: number;
  jumpInputSeq?: number;
  direction: CharacterCommand['direction'];
  jump?: CharacterCommand['jump'];
}

function finiteVector(vector: { x: number; y: number } | null | undefined) {
  return !!vector && Number.isFinite(vector.x) && Number.isFinite(vector.y);
}

function validSeed(seed: MovementPredictionSeed | undefined) {
  const state = seed?.fighter;
  return !!state && state.visible === true && state.dead === false && state.pendingSpawn === false &&
    typeof state.terrainDirty === 'boolean' && typeof state.grounded === 'boolean' &&
    finiteVector(state.position) && finiteVector(state.bodyPosition) &&
    finiteVector(state.velocity) && finiteVector(state.motion) &&
    (state.supportNormal === null || finiteVector(state.supportNormal)) &&
    (state.airborne === null || state.airborne === 'jump' || state.airborne === 'backflip') &&
    (state.facing === -1 || state.facing === 1) && (state.flipDirection === -1 || state.flipDirection === 1) &&
    Number.isFinite(state.blastTime) && state.blastTime >= 0 && Number.isFinite(state.flipTime) && state.flipTime >= 0 &&
    (state.walkDirection === -1 || state.walkDirection === 0 || state.walkDirection === 1) &&
    (seed.heldDirection === -1 || seed.heldDirection === 0 || seed.heldDirection === 1) &&
    Number.isSafeInteger(seed.remainingTicks) && seed.remainingTicks >= 0 && seed.remainingTicks <= movementInputLifetimeTicks;
}

export class MovementPrediction {
  private readonly world: Rapier.World;
  private readonly colliders: TerrainColliders;
  private readonly actor: CharacterController;
  private readonly unsubscribe: () => void;
  private readonly history = Array.from({ length: historyLimit }, (): PredictedTick => ({
    tick: -1, inputSeq: 0, direction: 0,
  }));
  private readonly commands = new Array<PendingMove | undefined>(queueLimit);
  private commandHead = 0;
  private commandCount = 0;
  private readonly input: CharacterCommand = { direction: 0 };
  private readonly readInput = () => {
    this.consumed = true;
    return this.tick <= this.expires ? this.input : idle;
  };

  private basis?: { snapshot: BattleSnapshot; session: string; ack: number; startedAt: number };
  private observed?: BattleSnapshot;
  private blocked?: BattleSnapshot;
  private tick = 0;
  private inputSeq = 0;
  private jumpInputSeq?: number;
  private expires = 0;
  private consumed = false;
  private fell = false;
  private queriesDirty = true;
  private terrainError?: Error;
  private lastTime?: number;
  private accumulator = 0;

  constructor(api: typeof Rapier, terrain: TerrainState, map: MapConfig, slot: number) {
    this.world = createMovementWorld(api);
    this.colliders = new TerrainColliders(api, this.world, terrain);
    try {
      this.colliders.build();
      this.actor = new CharacterController(api, this.world, map.worldWidth, map.worldHeight,
        (x, y, radius) => this.colliders.overlapsSolid(x, y, radius), slot, () => false,
        () => true, () => { this.fell = true; return true; }, () => {}, map.spawnPoints.map(({ x }) => x), map.waterY);
    } catch (error) {
      this.world.free();
      throw error;
    }
    this.unsubscribe = terrain.onChange((change) => {
      this.reset();
      try {
        this.colliders.update(change);
        this.queriesDirty = true;
      } catch (error) {
        this.terrainError = new Error('Не удалось обновить коллайдеры предсказания.', { cause: error });
      }
    });
  }

  get state() {
    const basis = this.basis;
    if (!basis) return;
    return {
      tick: this.tick, baseTick: basis.snapshot.tick, baseAck: basis.ack, inputSession: basis.session,
      turn: basis.snapshot.turn, terrainRevision: basis.snapshot.terrainRevision, terrainHash: basis.snapshot.terrainHash,
      movement: this.actor.exportMovementState(), pose: this.actor.movementPose(timestep),
    };
  }

  inputAt(tick: number): Readonly<PredictedTick> | undefined {
    if (!this.basis || !Number.isSafeInteger(tick) || tick <= this.basis.snapshot.tick ||
        tick > this.tick || this.tick - tick >= historyLimit) return;
    const frame = this.history[tick % historyLimit];
    if (frame.tick === tick) return frame;
  }

  sync(snapshot: BattleSnapshot, session: string, ack: number, now: number) {
    if (this.terrainError) throw this.terrainError;
    this.observed = snapshot;
    const basis = this.basis;
    if (basis?.session === session && basis.snapshot.turn === snapshot.turn &&
        basis.snapshot.terrainRevision === snapshot.terrainRevision && basis.snapshot.terrainHash === snapshot.terrainHash) return;
    if (basis) {
      this.reset();
      // This snapshot can already be the authoritative state of the new context.
      this.blocked = undefined;
    }
    if (snapshot === this.blocked) return;
    this.restore(snapshot, session, ack, now);
  }

  restore(snapshot: BattleSnapshot, session: string, ack: number, now: number) {
    const seed = snapshot.movementPrediction;
    if (!seed || !validSeed(seed) || !Number.isSafeInteger(snapshot.tick) || snapshot.tick < 0 ||
        !Number.isSafeInteger(ack) || ack < 0) return false;

    this.restoreActor(seed.fighter);
    this.clearCommands();
    this.basis = { snapshot, session, ack, startedAt: now };
    this.blocked = undefined;
    this.tick = snapshot.tick;
    this.input.direction = seed.heldDirection;
    this.input.jump = undefined;
    this.inputSeq = ack;
    this.jumpInputSeq = undefined;
    this.expires = this.tick + seed.remainingTicks;
    this.lastTime = now;
    this.accumulator = 0;
    this.fell = false;
    return true;
  }

  private restoreActor(state: MovementState) {
    this.actor.restoreMovementState(state);
    if (!this.queriesDirty) return;
    // Register the current terrain in Rapier before the controller's first sweep.
    // The actor's current and next body transforms are identical for this step.
    this.world.step();
    this.queriesDirty = false;
  }

  accept(session: string, command: PendingMove) {
    const basis = this.basis;
    if (!basis || session !== basis.session || command.turn !== basis.snapshot.turn) return;

    // The transport assigns sequences and reads the monotonic clock in send order.
    const tail = this.commands[(this.commandHead + this.commandCount - 1 + queueLimit) % queueLimit];
    if (command.inputSeq <= (tail?.inputSeq ?? this.inputSeq)) return;
    if (this.commandCount === queueLimit) {
      this.reset();
      return;
    }
    this.commands[(this.commandHead + this.commandCount) % queueLimit] = command;
    this.commandCount++;
  }

  private applyCommands(boundary: number) {
    while (this.commandCount) {
      const command = this.commands[this.commandHead]!;
      if (command.sentAt > boundary) break;
      this.commands[this.commandHead] = undefined;
      this.commandHead = (this.commandHead + 1) % queueLimit;
      this.commandCount--;

      this.inputSeq = command.inputSeq;
      this.input.direction = command.direction;
      if (command.jump) {
        this.input.jump = command.jump;
        this.jumpInputSeq = command.inputSeq;
      }
      // this.tick is still the previous tick, as on the server between steps.
      this.expires = this.tick + movementInputLifetimeTicks;
    }
  }

  advance(now: number) {
    const basis = this.basis;
    if (!basis || this.lastTime === undefined || now <= this.lastTime) return;
    this.lastTime = now;
    const elapsedTicks = this.tick - basis.snapshot.tick;
    const previousBoundary = basis.startedAt + elapsedTicks * stepMs;
    this.accumulator = now - previousBoundary;
    if (now >= basis.startedAt + (elapsedTicks + maxSteps + 1) * stepMs) {
      this.reset();
      return;
    }
    let boundary = previousBoundary;
    for (let steps = 1; steps <= maxSteps && this.basis; steps++) {
      // Derive boundaries from the epoch so rounding does not accumulate across frames.
      const next = basis.startedAt + (elapsedTicks + steps) * stepMs;
      if (this.accumulator < next - boundary) break;
      this.step(next, basis.ack);
      if (!this.basis) break;
      boundary = next;
      this.accumulator = now - boundary;
    }
  }

  private step(boundary: number, baseAck: number) {
    this.applyCommands(boundary);
    this.tick++;
    this.consumed = false;
    this.actor.beforeStep(timestep, this.readInput);
    this.world.step();
    this.actor.afterStep(timestep);
    if (this.fell) {
      this.reset();
      return;
    }
    const applied = this.consumed && this.tick <= this.expires;
    const frame = this.history[this.tick % historyLimit];
    frame.tick = this.tick;
    frame.inputSeq = applied && this.inputSeq > baseAck ? this.inputSeq : 0;
    frame.direction = applied ? this.input.direction : 0;
    frame.jump = applied ? this.input.jump : undefined;
    frame.jumpInputSeq = applied ? this.jumpInputSeq : undefined;
    if (this.consumed) {
      this.input.jump = undefined;
      this.jumpInputSeq = undefined;
    }
  }

  private clearCommands() {
    this.commands.fill(undefined);
    this.commandHead = 0;
    this.commandCount = 0;
  }

  reset() {
    if (this.commandCount) this.clearCommands();
    this.blocked = this.observed;
    this.basis = undefined;
    this.lastTime = undefined;
    this.accumulator = 0;
    this.input.direction = 0;
    this.input.jump = undefined;
    this.jumpInputSeq = undefined;
    this.expires = 0;
  }

  dispose() {
    this.reset();
    this.unsubscribe();
    this.actor.dispose();
    this.world.free();
    this.colliders.boundaries.clear();
  }
}
