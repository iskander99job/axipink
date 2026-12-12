import type * as Rapier from '@dimforge/rapier2d-compat';
import { CharacterController } from '../character-controller';
import type { CharacterCommand, MovementState } from '../character-controller';
import type { MapConfig } from '../maps';
import { createMovementWorld, timestep } from '../physics-units';
import { TerrainColliders } from '../terrain-colliders';
import type { TerrainState } from '../terrain-state';
import type { PendingMove } from './input-history';
import type { PredictionDiagnostics } from './prediction-diagnostics';
import { movementInputLifetimeTicks } from './protocol';
import type { BattleSnapshot, MovementPredictionSeed } from './protocol';

const historyLimit = 256;
const queueLimit = 256;
const maxSteps = 4;
const maxReplaySteps = 16;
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

interface AuthoritativeMovement {
  snapshot: BattleSnapshot;
  session: string;
  ack: number;
  inputAt: number;
  receivedAt: number;
  acknowledgedMove?: PendingMove;
  processedTick?: number;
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

  private basis?: AuthoritativeMovement;
  private candidate?: AuthoritativeMovement;
  private startedAt = 0;
  private baseLocalTick = 0;
  private inputPhaseOffset?: number;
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

  constructor(api: typeof Rapier, terrain: TerrainState, map: MapConfig, slot: number,
    private readonly diagnostics?: PredictionDiagnostics) {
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
      this.reset('Terrain');
      try {
        this.colliders.update(change);
        this.queriesDirty = true;
      } catch (error) {
        this.terrainError = new Error('Не удалось обновить коллайдеры предсказания.', { cause: error });
      }
    });
  }

  get active() { return this.basis !== undefined; }

  get state() {
    const basis = this.basis;
    if (!basis) return;
    return {
      tick: this.tick, baseTick: basis.snapshot.tick, baseLocalTick: this.baseLocalTick,
      baseAck: basis.ack, inputSession: basis.session,
      turn: basis.snapshot.turn, terrainRevision: basis.snapshot.terrainRevision, terrainHash: basis.snapshot.terrainHash,
      movement: this.actor.exportMovementState(), pose: this.actor.movementPose(timestep),
    };
  }

  get renderPose() {
    if (!this.basis) return;
    return { position: this.actor.position, pose: this.actor.movementPose(timestep) };
  }

  inputAt(tick: number): Readonly<PredictedTick> | undefined {
    if (!this.basis || !Number.isSafeInteger(tick) || tick <= this.baseLocalTick ||
        tick > this.tick || this.tick - tick >= historyLimit) return;
    const frame = this.history[this.historyIndex(tick)];
    if (frame.tick === tick) return frame;
  }

  sync(snapshot: BattleSnapshot, session: string, ack: number, inputAt: number, receivedAt: number,
    acknowledgedMove?: PendingMove, processedTick?: number) {
    if (this.terrainError) throw this.terrainError;
    if (snapshot === this.observed) return;
    this.observed = snapshot;
    const context = this.candidate ?? this.basis;
    if (context && (context.session !== session || context.snapshot.turn !== snapshot.turn ||
        context.snapshot.activeSlot !== snapshot.activeSlot || context.snapshot.terrainRevision !== snapshot.terrainRevision ||
        context.snapshot.terrainHash !== snapshot.terrainHash)) {
      this.reset('Context changed');
      this.blocked = undefined;
    }
    // A newer ACK can remove commands still needed to replay an older queued seed.
    if (this.candidate && this.candidate.ack < ack) this.candidate = undefined;
    if (!snapshot.movementPrediction || snapshot === this.blocked) return;
    if (!validSeed(snapshot.movementPrediction) || !Number.isSafeInteger(snapshot.tick) || snapshot.tick < 0 ||
        !Number.isSafeInteger(ack) || ack < 0 || !Number.isFinite(inputAt)) {
      this.reset('Invalid snapshot');
      return;
    }
    this.candidate = { snapshot, session, ack, inputAt, receivedAt, acknowledgedMove, processedTick };
  }

  private reconcile(candidate: AuthoritativeMovement, now: number, pending: readonly PendingMove[], characterId: string) {
    const seed = candidate.snapshot.movementPrediction!;
    const previous = this.basis;
    if (!previous) this.startedAt = candidate.inputAt;
    const target = this.tickAt(now);
    let offset = this.inputPhaseOffset;
    const { acknowledgedMove, processedTick, snapshot } = candidate;
    if (offset === undefined && acknowledgedMove?.inputSeq === candidate.ack &&
        (!acknowledgedMove.jump || acknowledgedMove.jump === seed.fighter.airborne) &&
        acknowledgedMove.turn === snapshot.turn && acknowledgedMove.characterId === characterId &&
        acknowledgedMove.direction === seed.heldDirection &&
        processedTick !== undefined && Number.isSafeInteger(processedTick) && processedTick > 0 && processedTick <= snapshot.tick) {
      // The acknowledge tick is paired with the local boundary of the actual input.
      offset = this.commandTick(acknowledgedMove) - processedTick;
    }
    const anchor = offset === undefined
      ? Math.round((candidate.inputAt - this.startedAt) / stepMs)
      : snapshot.tick + offset;
    if (anchor > target) {
      this.candidate = candidate;
      return false;
    }
    if (target - anchor > maxReplaySteps) {
      this.reset('Replay limit');
      return true;
    }

    for (const command of pending) {
      if (!this.matchesCommand(candidate, command, characterId)) continue;
      if (command.direction !== seed.heldDirection || command.jump) {
        const firstNewTick = this.commandTick(command);
        if (firstNewTick <= anchor) {
          // Applying this seed would cover a local interval the server hasn't
          // processed. Keep advancing the existing branch until a compatible seed arrives.
          if (previous && target - firstNewTick + 1 > maxReplaySteps) {
            this.reset('ACK delayed');
            return true;
          }
          return false;
        }
        break;
      }
    }

    const diagnostics = this.diagnostics;
    const comparisonTick = diagnostics && previous && this.tick >= anchor && this.tick <= target ? this.tick : undefined;
    const beforeX = comparisonTick === undefined ? 0 : this.actor.position.x;
    const beforeY = comparisonTick === undefined ? 0 : this.actor.position.y;
    this.inputPhaseOffset = offset;
    this.restoreActor(seed.fighter);
    this.clearCommands();
    this.basis = candidate;
    this.baseLocalTick = this.tick = anchor;
    this.input.direction = seed.heldDirection;
    this.input.jump = undefined;
    this.inputSeq = candidate.ack;
    this.jumpInputSeq = undefined;
    this.expires = anchor + seed.remainingTicks;
    this.fell = false;
    for (const command of pending) {
      if (!this.matchesCommand(candidate, command, characterId)) continue;
      const tick = this.commandTick(command);
      if (tick <= anchor) {
        // This direction is already held in the seed. An older heartbeat can
        // supply its remaining lifetime without adding held movement ticks.
        this.expires = Math.max(this.expires, tick - 1 + movementInputLifetimeTicks);
        this.inputSeq = command.inputSeq;
      } else {
        this.accept(candidate.session, command);
      }
    }
    let dx = 0;
    let dy = 0;
    if (comparisonTick !== undefined) {
      this.replayTo(comparisonTick, candidate.ack);
      dx = this.actor.position.x - beforeX;
      dy = this.actor.position.y - beforeY;
    }
    this.replayTo(target, candidate.ack);
    if (this.basis) {
      this.lastTime = now;
      this.accumulator = now - this.boundary(this.tick);
      diagnostics?.recordReplay(target - anchor);
      if (comparisonTick !== undefined) {
        diagnostics?.recordCorrection(now, this.boundary(comparisonTick), dx, dy, candidate.session, snapshot.turn, candidate.ack);
      }
      // A settled idle interval is a safe place to use a newer delay estimate for the next burst.
      if (previous?.ack === candidate.ack && !pending.length && !this.commandCount && !this.input.direction &&
          this.actor.onGround && seed.fighter.grounded && !seed.fighter.blastTime && !seed.heldDirection) {
        this.inputPhaseOffset = undefined;
      }
    }
    return true;
  }

  private replayTo(tick: number, ack: number) {
    while (this.basis && this.tick < tick) this.step(this.boundary(this.tick + 1), ack);
  }

  private matchesCommand(candidate: AuthoritativeMovement, command: PendingMove, characterId: string) {
    return command.inputSeq > candidate.ack && command.turn === candidate.snapshot.turn && command.characterId === characterId;
  }

  private commandTick(command: PendingMove) {
    const tick = this.tickAt(command.sentAt);
    return this.boundary(tick) === command.sentAt ? tick : tick + 1;
  }

  private boundary(tick: number) { return this.startedAt + tick * stepMs; }

  private tickAt(time: number) {
    const estimate = Math.floor((time - this.startedAt) / stepMs);
    if (this.boundary(estimate + 1) <= time) return estimate + 1;
    return this.boundary(estimate) > time ? estimate - 1 : estimate;
  }

  private historyIndex(tick: number) { return (tick % historyLimit + historyLimit) % historyLimit; }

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
      this.reset('Command limit');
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

  advance(now: number, pending: readonly PendingMove[], characterId: string) {
    if (this.basis && now >= this.boundary(this.tick + maxSteps + 1)) {
      this.reset('Frame backlog');
      return;
    }
    const candidate = this.candidate;
    if (candidate && candidate.receivedAt <= now) {
      this.candidate = undefined;
      if (this.reconcile(candidate, now, pending, characterId)) return;
    }
    const basis = this.basis;
    if (!basis || this.lastTime === undefined || now <= this.lastTime) return;
    this.lastTime = now;
    let boundary = this.boundary(this.tick);
    this.accumulator = now - boundary;
    for (let steps = 0; steps < maxSteps && this.basis; steps++) {
      const next = this.boundary(this.tick + 1);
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
      this.reset('Fall');
      return;
    }
    const applied = this.consumed && this.tick <= this.expires;
    const frame = this.history[this.historyIndex(this.tick)];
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

  reset(reason: string) {
    if (this.basis) this.diagnostics?.fallback(reason);
    this.inputPhaseOffset = undefined;
    if (this.commandCount) this.clearCommands();
    this.blocked = this.observed;
    this.basis = this.candidate = undefined;
    this.lastTime = undefined;
    this.accumulator = 0;
    this.input.direction = 0;
    this.input.jump = undefined;
    this.jumpInputSeq = undefined;
    this.expires = 0;
  }

  dispose() {
    this.reset('Disposed');
    this.unsubscribe();
    this.actor.dispose();
    this.world.free();
    this.colliders.boundaries.clear();
  }
}
