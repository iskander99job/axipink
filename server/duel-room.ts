import { TimedTerrain } from './load/server-metrics';
import type { ServerMetrics } from './load/server-metrics';
import { randomBytes, randomUUID } from 'node:crypto';
import { Room } from '@colyseus/core';
import type { Client } from '@colyseus/core';
import * as rapier from '@dimforge/rapier2d-compat';
import { maps, randomMapId } from '../src/maps';
import type { MapId } from '../src/maps';
import { BattlePhysics, timestep } from '../src/battle-physics';
import { duelConfig } from '../src/battle/battle-config';
import { CharacterController } from '../src/character-controller';
import type { CharacterCommand } from '../src/character-controller';
import { DuelRules } from '../src/duel-rules';
import type { PresentationCue } from '../src/presentation-cue';
import { TerrainState } from '../src/terrain-state';
import type { SolidSource } from '../src/terrain-state';
import type { TerrainPolygons } from '../src/terrain-polygons';
import { applyTerrainUpdate, encodeChunk, terrainHash } from '../src/network/terrain-sync';
import {
  inputSequenceVersion, inviteExpiredCloseCode, inviteLifetimeMs, movementInputLifetimeTicks,
  movementPredictionVersion, privateDuelRoom, reconnectSeconds, snapshotIntervalMs,
} from '../src/network/protocol';
import type { BattleSnapshot, MatchInfo, TerrainRevision, TerrainHash, TerrainUpdate } from '../src/network/protocol';
import type { CheckpointStore, FinishReason } from './db/checkpoints';

import type { Pool } from 'pg';
import { inspectDuelStart, returnDeadline, rememberDisconnect, clearReturn, creatorRoom, loadCreatorDuel, releaseCreatorRoom, type DuelCheckpoint } from './creator-duel';
import { duelConfig as onlineConfig } from '../src/network/duel-config';

interface RoomOptions {
  pool?: Pool;
  inviteId?: string;
  arenas: ReadonlyMap<MapId, { source: SolidSource; version: string }>;
  polygons: TerrainPolygons;
  metrics?: ServerMetrics;
  checkpoints: CheckpointStore;
}
interface InputSession {
  id: string;
  mode?: 'legacy' | 'sequenced';
  lastReceived: number;
  lastAccepted: number;
  lastProcessed: number;
  lastProcessedTick: number;
}

function inputSession(): InputSession {
  return { id: randomUUID(), lastReceived: 0, lastAccepted: 0, lastProcessed: 0, lastProcessedTick: 0 };
}

interface Seat {
  lastPresence?: number;
  slot: number;
  ready: boolean;
  lastSync: number;
  deadline?: number;
  expired?: boolean;
  input: InputSession;
}
const idle: CharacterCommand = { direction: 0 };
const stepMs = timestep * 1000;
const snapshotSteps = Math.round(snapshotIntervalMs / stepMs);

export class DuelRoom extends Room {
  maxClients = 2;
  maxMessagesPerSecond = 80;
  private saving = false;
  private markingStart = false;
  private expiresAt?: number;
  private inviteId?: string;
  private pool?: Pool;
  private profiles?: Awaited<ReturnType<typeof loadCreatorDuel>>['profiles'];
  private saved?: DuelCheckpoint;
  private readonly seats = new Map<string, Seat>();
  private readonly cues: PresentationCue[] = [];
  private terrain!: TerrainState;
  private physics!: BattlePhysics;
  private rules!: DuelRules;
  private started = false;
  private ended = false;
  private tick = 0;
  private snapshotSequence = 0;
  private turn = 0;
  private turnNumber = 0;
  private revision: TerrainRevision = 0;
  private hash: TerrainHash = '';
  private input = idle;
  private inputExpires = 0;
  private pendingInput?: InputSession;
  private unsubscribeTerrain?: () => void;
  private inviteTimeout?: ReturnType<Room['clock']['setTimeout']>;
  private readonly battleId = randomUUID();
  private readonly createdAt = new Date();
  private checkpointRevision = 0;
  private checkpoints!: CheckpointStore;
  private mapId!: MapId;
  private mapVersion!: string;

  private metrics?: ServerMetrics;
  onUncaughtException?: Room['onUncaughtException'];

  async onCreate({ arenas, polygons, metrics, checkpoints, inviteId, pool }: RoomOptions) {
    if (this.roomName === creatorRoom) {
      if (!inviteId || !pool) throw Error('Нет приглашения.');
      this.inviteId = inviteId;
      this.pool = pool;
      this.maxClients = 2;
      await this.setPrivate();
      const duel = await loadCreatorDuel(pool, inviteId);
      this.expiresAt = duel.expiresAt;
      if (returnDeadline(inviteId, 0) !== undefined && !duel.saved?.snapshot.result) {
        this.started = true;
        this.ended = !!duel.saved;
        this.autoDispose = false;
      }
      if (duel.expiresAt) this.inviteTimeout = this.clock.setTimeout(() => {
        if (!this.started) void this.disconnect(inviteExpiredCloseCode);
      }, Math.max(0, duel.expiresAt - Date.now()));
      this.profiles = duel.profiles;
      this.saved = duel.saved ?? undefined;
    }
    if (this.roomName === privateDuelRoom) {
      this.roomId = `invite-${randomBytes(16).toString('hex')}`;
      await this.setPrivate();
    }
    this.metrics = metrics;
    this.checkpoints = checkpoints;
    // The invite UUID fixes the map and spawn draw across room disposal and restarts.
    let seed = parseInt(this.inviteId?.slice(0, 8) ?? '0', 16);
    const random = this.inviteId ? () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    } : Math.random;
    this.mapId = this.saved?.info.mapId ?? randomMapId(random);
    const arena = arenas.get(this.mapId);
    if (!arena) throw Error(`Геометрия карты ${this.mapId} недоступна.`);
    const { source, version } = arena;
    this.mapVersion = version;
    if (metrics) {
      this.onUncaughtException = (error, method) => {
        metrics.error(method);
        console.error(error);
      };
    }
    this.terrain = metrics ? new TimedTerrain(polygons, source, metrics) : new TerrainState(polygons, source);
    metrics?.created(this.roomId);
    this.hash = terrainHash(this.terrain);
    this.physics = new BattlePhysics(rapier, this.terrain, maps[this.mapId],
      (cue) => {
        if (cue.type === 'explosion') metrics?.explosion(this.roomId);
        if (cue.type === 'rocket-shot') metrics?.shot();
        this.cues.push(cue);
      }, (...args) => new CharacterController(...args));
    const ids = this.saved && [...this.saved.info.players, ...this.saved.info.fighters].map(item => item.id);
    this.rules = new DuelRules(this.physics, this.inviteId
      ? { ...duelConfig, turnSeconds: onlineConfig.liveTurnSeconds } : duelConfig, () => ids?.shift() ?? randomUUID(), (event) => {
      if (event.damage) this.cues.push({ type: 'damage' });
      if (event.dead) this.cues.push({ type: 'death' });
    }, (phase) => {
      if (phase === 'TURN_START' && this.rules.core.canControl) this.cues.push({ type: 'turn-start' });
    });
    if (this.inviteId) {
      this.physics.resetScenario(2, this.rules, random);
      this.physics.weapon.aim.setDegrees(12);
      if (this.saved) {
        const { snapshot, terrain } = this.saved;
        applyTerrainUpdate(this.terrain, terrain);
        this.hash = terrain.hash;
        this.revision = terrain.revision;
        this.tick = snapshot.tick;
        this.snapshotSequence = snapshot.sequence;
        this.turn = snapshot.turn;
        snapshot.fighters.forEach((pose, slot) => {
          const fighter = this.rules.core.participants.fighters[slot];
          this.rules.core.health.damage(fighter.id, duelConfig.maxHp - pose.hp);
          this.physics.fighterAt(slot).spawnAt(pose, pose.facing);
          if (!pose.visible) this.physics.fighterAt(slot).kill();
        });
        if (!snapshot.result) {
          this.rules.core.turn.begin(this.rules.core.participants.players[snapshot.activeSlot].id);
          this.rules.core.turn.restoreWind(snapshot.wind);
          this.physics.selectCharacter(snapshot.activeSlot);
          this.physics.weapon.aim.setDegrees(snapshot.angle * 180 / Math.PI);
        }
      }
    }
    this.unsubscribeTerrain = this.terrain.onChange(({ chunks }) => {
      this.revision++;
      this.hash = terrainHash(this.terrain);
      this.broadcast('terrain', { revision: this.revision, hash: this.hash, full: false,
        chunks: chunks.map(encodeChunk) } satisfies TerrainUpdate);
    });
    this.onMessage('info', (client) => this.sendInfo(client));
    if (this.inviteId) {
      this.onMessage('presence', (client, visible) => {
        const seat = this.seats.get(client.sessionId);
        if (!seat || seat.lastPresence === undefined || typeof visible !== 'boolean' || this.rules.finished) return;
        seat.lastPresence = Date.now();
        if (!visible) this.markAway(seat);
        else if (!seat.ready) this.ready(client);
      });
      this.clock.setInterval(() => {
        if (this.expiresAt !== undefined && this.clients.length) void this.resumeOnline();
        for (const seat of this.seats.values()) {
          if (seat.lastPresence !== undefined && Date.now() - seat.lastPresence >= 8000) this.markAway(seat);
        }
      }, 1000);
    }
    this.onMessage('ready', (client) => this.ready(client));
    this.onMessage('restored', (client, state) => this.restored(client, state));
    this.onMessage('terrain-request', (client) => this.sendTerrain(client));
    this.onMessage('input', (client, payload: unknown) => this.receive(client, payload));
    this.setFixedTimestep(() => this.advance(), 60);
    if (this.roomName === privateDuelRoom) {
      this.inviteTimeout = this.clock.setTimeout(() => void this.disconnect(inviteExpiredCloseCode), inviteLifetimeMs);
    }
  }

  onJoin(client: Client) {
    client.reconnectionToken = randomBytes(32).toString('base64url');
    const slot = this.inviteId ? client.auth.slot : Array.from(this.seats.values()).some((seat) => seat.slot === 0) ? 1 : 0;
    if ([...this.seats.values()].some(entry => entry.slot === slot)) throw Error('Дуэль уже открыта.');

    this.seats.set(client.sessionId, { slot, ready: false, lastSync: -Infinity, input: inputSession() });
  }

  onDrop(client: Client) {
    if (this.inviteId) {
      const dropped = this.seats.get(client.sessionId);
      if (dropped) this.markAway(dropped);
      return;
    }
    const seat = this.seats.get(client.sessionId);
    if (!this.started || this.ended || !seat || seat.expired) return;
    const now = performance.now();
    seat.ready = false;
    seat.deadline ??= now + reconnectSeconds * 1000;
    const remaining = (seat.deadline - now) / 1000;
    if (remaining <= 0) return;
    this.metrics?.stop(this.roomId);
    this.discardMovement();
    this.physics.weapon.cancel();
    this.turn++;
    // Colyseus retains the session and reserves its place while the socket is absent.
    void this.allowReconnection(client, remaining).catch(() => {});
    this.publish();
  }

  onReconnect(client: Client) {
    client.reconnectionToken = randomBytes(32).toString('base64url');
    const seat = this.seats.get(client.sessionId);
    if (seat) {
      seat.lastSync = -Infinity;
      seat.input = inputSession();
    }
  }

  onLeave(client: Client) {
    if (this.inviteId) {
      const seat = this.seats.get(client.sessionId);
      if (seat) this.markAway(seat);
      this.seats.delete(client.sessionId);
      return;
    }
    const seat = this.seats.get(client.sessionId);
    if (!seat) return;
    if (!this.started || this.ended) {
      this.seats.delete(client.sessionId);
      if (!this.started && this.roomName === privateDuelRoom && seat.slot === 0) {
        void this.disconnect();
      }
      return;
    }
    seat.ready = false;
    seat.expired = true;
    this.resolveAbsences();
    if (!this.ended) this.publish();
  }

  private markAway(seat: Seat) {
    if (!seat.ready || !this.inviteId || this.rules.finished) return;
    seat.ready = false;
    if (!this.started) return;
    rememberDisconnect(this.inviteId, seat.slot);
    this.discardMovement();
    if (this.rules.core.participants.players[seat.slot].id === this.rules.core.turn.playerId) {
      this.physics.weapon.cancel();
    }
    this.broadcast('snapshot', this.liveSnapshot([]));
  }

  private resolveAbsences() {
    const seats = [...this.seats.values()];
    for (const seat of seats) {
      if (!seat.ready && seat.deadline !== undefined && performance.now() >= seat.deadline) seat.expired = true;
    }
    const expired = seats.find((seat) => seat.expired);
    if (!expired) return;
    if (seats.every((seat) => seat.expired)) {
      this.ended = true;
      this.saveCheckpoint('both_disconnected');
      void this.disconnect();
    } else if (seats.some((seat) => seat.ready)) {
      this.rules.surrender(this.rules.core.participants.players[expired.slot].id);
      this.publish('disconnect');
    }
  }

  private get paused() { return !this.inviteId && [...this.seats.values()].some((seat) => !seat.ready); }

  private sendInfo(client: Client) {
    const seat = this.seats.get(client.sessionId);
    if (!seat) return;
    client.send('info', this.matchInfo(seat.slot));
  }

  private matchInfo(slot: number): MatchInfo {
    const { players, fighters } = this.saved?.info ?? this.rules.core.participants;
    return { mapId: this.mapId, slot, players: this.profiles
      ? players.map((player, index) => ({ ...player, ...this.profiles![index] })) : players,
      fighters, maxHp: duelConfig.maxHp };
  }

  private sendTerrain(client: Client) {
    const seat = this.seats.get(client.sessionId);
    const now = performance.now();
    if (!seat || now - seat.lastSync < 1000) return;
    seat.lastSync = now;
    client.send('terrain', this.saved?.terrain ?? { revision: this.revision, hash: this.hash, full: true,
      chunks: Array.from(this.terrain.solidChunks(), encodeChunk) } satisfies TerrainUpdate);
  }

  private ready(client: Client) {
    const seat = this.seats.get(client.sessionId);
    if (!seat) return;
    if (this.inviteId) {
      const deadline = returnDeadline(this.inviteId, seat.slot);
      if (deadline !== undefined && Date.now() >= deadline) { client.leave(); return; }
      seat.lastPresence = Date.now();
      clearReturn(this.inviteId, seat.slot);
      seat.ready = true;
      this.sendTerrain(client);
      if (!this.started && !this.saved) client.send('snapshot', this.liveSnapshot([]));
      this.resumeOnline();
    }
    if (this.saved) {
      this.sendTerrain(client);
      client.send('snapshot', this.withInputAck({ ...this.saved.snapshot, pauseMs: this.onlinePauseMs }));
      return;
    }
    if (this.started) {
      if (this.inviteId) seat.ready = true;
      this.sendTerrain(client);
      client.send('snapshot', this.liveSnapshot([]));
      return;
    }
    seat.ready = true;
    if (this.inviteId) return;
    if (this.seats.size !== this.maxClients || [...this.seats.values()].some((entry) => !entry.ready)) return;
    this.started = true;
    this.inviteTimeout?.clear();
    this.metrics?.start(this.roomId);
    if (this.inviteId) this.autoDispose = false;
    else void this.lock();
    this.physics.resetScenario(2, this.rules);
    this.physics.weapon.aim.setDegrees(12);
    this.publish();
  }

  private async resumeOnline() {
    if (this.saving || (this.started && !this.saved) || this.saved?.snapshot.result) return;
    const bothReady = () => this.seats.size === 2 && [...this.seats.values()].every(seat => seat.ready);
    if (this.markingStart || (!bothReady() && this.expiresAt === undefined)) return;
    if (this.expiresAt !== undefined) {
      this.markingStart = true;
      try {
        const status = await inspectDuelStart(this.pool!, this.inviteId!, bothReady);
        if (status.expired) { await this.disconnect(inviteExpiredCloseCode); return; }
        for (const client of this.clients) {
          const slot = this.seats.get(client.sessionId)?.slot;
          if (slot !== undefined) client.send('duel-busy', {
            current: status.busy?.[slot] ?? null, opponent: !!status.busy?.[1 - slot],
          });
        }
        if (!status.start) return;
        this.expiresAt = undefined;
        this.inviteTimeout?.clear();
      } catch {
        void this.disconnect();
        return;
      } finally { this.markingStart = false; }
      // A client can leave while PostgreSQL is committing the start.
      for (const slot of [0, 1]) {
        if (![...this.seats.values()].some(seat => seat.slot === slot && seat.ready)) {
          rememberDisconnect(this.inviteId!, slot);
        }
      }
    }
    this.saved = undefined;
    this.started = true;
    this.ended = false;
    this.autoDispose = false;
    this.publish();
  }

  private restored(client: Client, state: unknown) {
    const seat = this.seats.get(client.sessionId);
    if (!this.started || this.ended || !seat || seat.ready || seat.expired || !state || typeof state !== 'object') return;
    this.resolveAbsences();
    if (seat.expired || this.ended) return;
    const { revision, hash } = state as Record<string, unknown>;
    if (revision !== this.revision || hash !== this.hash) {
      this.sendTerrain(client);
      client.send('snapshot', this.liveSnapshot([]));
      return;
    }
    seat.ready = true;
    seat.deadline = undefined;
    if (!this.paused) this.metrics?.start(this.roomId);
    this.resolveAbsences();
    if (!this.ended) this.publish();
  }

  private receive(client: Client, payload: unknown) {
    if (!payload || typeof payload !== 'object') return;
    const seat = this.seats.get(client.sessionId);
    if (!seat) return;
    const command = payload as Record<string, unknown>;
    if (command.type === 'move') {
      this.receiveMovement(seat, command);
      return;
    }
    if (!this.acceptsInput(seat)) return;
    const { core } = this.rules;
    const fighter = core.participants.fighters[seat.slot];
    if (command.characterId !== fighter.id) return;
    if (command.type === 'surrender') {
      if (core.turn.phase === 'BATTLE_START' || !this.rules.surrender(fighter.ownerId)) return;
      if (this.inviteId) {
        this.ended = true;
        this.tick++;
        this.persistOnline();
      } else this.publish('surrender');
      return;
    }
    if (command.turn !== this.turn || fighter.ownerId !== core.turn.playerId) return;
    const dispatch = (action: Parameters<DuelRules['command']>[0]) =>
      this.rules.dispatch({ ...action, playerId: fighter.ownerId, characterId: fighter.id });
    const { weapon, character } = this.physics;
    switch (command.type) {
      case 'aim':
      case 'release': {
        const { angle } = command;
        if (typeof angle !== 'number' || !(Math.abs(angle) <= Math.PI) || !dispatch({ type: 'AIM', angle })) return;
        weapon.aim.setDegrees(angle * 180 / Math.PI);
        if (command.type === 'release') weapon.release();
        break;
      }
      case 'charge':
        if (dispatch({ type: 'CHARGE' })) weapon.hold(character);
        break;
      case 'cancel':
        if (core.canControl) weapon.cancel();
        break;
    }
  }

  private acceptsInput(seat: Seat) {
    return this.started && !this.ended && seat.ready && !this.paused && this.onlinePauseMs === undefined;
  }

  private receiveMovement(seat: Seat, command: Record<string, unknown>) {
    const { inputSeq, inputSession, characterId, turn, direction, jump } = command;
    const input = seat.input;
    const legacy = inputSeq === undefined && inputSession === undefined;
    if (legacy) {
      if (input.mode === 'sequenced') return;
      input.mode = 'legacy';
    } else {
      if (input.mode === 'legacy' || inputSession !== input.id || typeof inputSeq !== 'number' ||
          !Number.isSafeInteger(inputSeq) || inputSeq <= input.lastReceived) return;
      input.mode = 'sequenced';
      input.lastReceived = inputSeq;
    }

    const { core } = this.rules;
    const fighter = core.participants.fighters[seat.slot];
    if (this.acceptsInput(seat) && characterId === fighter.id && turn === this.turn &&
        fighter.ownerId === core.turn.playerId && (direction === -1 || direction === 0 || direction === 1) &&
        (jump === undefined || jump === 'jump' || jump === 'backflip') &&
        this.rules.dispatch({ type: 'MOVE', playerId: fighter.ownerId, characterId: fighter.id, direction, jump })) {
      this.input = { direction, jump: jump ?? this.input.jump };
      this.inputExpires = this.tick + movementInputLifetimeTicks;
      if (!legacy) {
        input.lastAccepted = input.lastReceived;
        this.pendingInput = input;
      }
    } else if (input.lastAccepted <= input.lastProcessed) {
      // A rejected command can advance the ACK only if no earlier accepted command is pending.
      input.lastProcessed = input.lastReceived;
      input.lastProcessedTick = this.tick;
    }
  }

  private finishPendingInput() {
    if (!this.pendingInput) return;
    this.pendingInput.lastProcessed = this.pendingInput.lastReceived;
    this.pendingInput.lastProcessedTick = this.tick;
    this.pendingInput = undefined;
  }

  private discardMovement() {
    this.input = idle;
    this.inputExpires = 0;
    this.finishPendingInput();
  }

  private advance() {
    if (this.inviteId && this.started && !this.rules.finished && !this.saving && this.waitForOnlinePlayers()) return;
    if (!this.started || this.ended) return;
    if (this.paused) {
      this.resolveAbsences();
      return;
    }
    this.tick++;
    const turn = this.rules.core.turn;
    const previous = turn.playerId;
    const previousPhase = turn.phase;
    const start = this.metrics && performance.now();
    let consumedInput = false;
    this.physics.fixedStep(() => {
      consumedInput = true;
      const input = this.tick <= this.inputExpires ? this.input : idle;
      this.input = { direction: input.direction };
      return input;
    });
    if (consumedInput) this.finishPendingInput();
    if (start !== undefined) this.metrics?.step(performance.now() - start);
    if (this.inviteId && (this.rules.finished || previous !== turn.playerId)) {
      this.ended = true;
      this.turn++;
      this.discardMovement();
      this.persistOnline();
      return;
    }
    if (previous !== turn.playerId) {
      this.discardMovement();
      this.turn++;
      this.metrics?.turn();
    }
    if (turn.phase === 'TURN_START' && previousPhase !== 'TURN_START') {
      this.turnNumber++;
      this.saveCheckpoint();
    }
    if (this.tick % snapshotSteps === 0 || this.rules.finished) this.publish();
  }

  private persistOnline() {
    if (this.rules.finished) this.discardMovement();
    this.saving = true;
    const frame = {
      info: this.matchInfo(0), snapshot: this.snapshot([]),
      terrain: { revision: this.revision, hash: this.hash, full: true,
        chunks: Array.from(this.terrain.solidChunks(), encodeChunk) },
    };
    void this.saveBattleSnapshot(frame);
  }

  private get onlinePauseMs() {
    if (!this.inviteId || this.rules.finished) return;
    const deadlines = [0, 1].map(slot => returnDeadline(this.inviteId!, slot)).filter((v): v is number => v !== undefined);
    if (deadlines.length) return Math.max(0, Math.max(...deadlines) - Date.now());
  }

  private waitForOnlinePlayers() {
    if (!this.inviteId || this.onlinePauseMs === undefined) return false;
    const phase = this.rules.core.turn.phase;
    if (['RETREAT', 'PROJECTILE_FLIGHT', 'PHYSICS_SETTLING', 'TURN_END'].includes(phase)) return false;
    const expired = [0, 1].filter(slot => (returnDeadline(this.inviteId!, slot) ?? Infinity) <= Date.now());
    if (expired.length === 2) {
      this.rules.core.result = { draw: true };
      this.rules.core.turn.finish();
    } else if (expired.length && [...this.seats.values()].some(seat => seat.ready && seat.slot !== expired[0])) {
      this.rules.surrender(this.rules.core.participants.players[expired[0]].id);
    } else return true;
    this.tick++;
    this.ended = true;
    this.persistOnline();
    return true;
  }

  private async saveBattleSnapshot(frame: DuelCheckpoint) {
    try {
      const outcome = frame.snapshot.result;
      if (outcome && 'winnerId' in outcome) {
        frame.snapshot.rewards = frame.info.players.map(player => player.id === outcome.winnerId
          ? onlineConfig.rewards.winner : onlineConfig.rewards.loser);
      }
      const rewards = frame.snapshot.rewards;
      const summary = outcome ? {
        winnerSlot: 'winnerId' in outcome ? frame.info.players.findIndex(player => player.id === outcome.winnerId) : null,
        rewards,
      } : null;
      const result = await this.pool!.query(`WITH saved AS (
        UPDATE duel_invites SET battle_snapshot=$2, battle_result=$8
        WHERE battle_id=$1 AND battle_result IS NULL
          AND COALESCE((battle_snapshot->'snapshot'->>'tick')::bigint,-1)<$3
        RETURNING creator_id, opponent_id
      ), credited AS (
        UPDATE players p SET
          xp=p.xp+CASE WHEN p.id=s.creator_id THEN $4::int ELSE $6::int END,
          coins=p.coins+CASE WHEN p.id=s.creator_id THEN $5::int ELSE $7::int END
        FROM saved s WHERE $4::int IS NOT NULL AND p.id IN (s.creator_id,s.opponent_id)
      ) SELECT creator_id FROM saved`,
        [this.inviteId, outcome ? null : frame, frame.snapshot.tick, rewards?.[0].xp, rewards?.[0].coins,
          rewards?.[1].xp, rewards?.[1].coins, summary]);
      if (!result.rowCount) { await this.disconnect(); return; }
    } catch (error) {
      console.error('Ошибка сохранения состояния дуэли', error);
      this.clock.setTimeout(() => void this.saveBattleSnapshot(frame), 1500);
      return;
    }
    this.saving = false;
    this.saved = frame;
    this.broadcast('snapshot', this.withInputAck({ ...frame.snapshot, pauseMs: this.onlinePauseMs }));
    this.autoDispose = !!frame.snapshot.result;
    if (this.autoDispose && !this.clients.length) void this.disconnect();
    else this.resumeOnline();
  }

  private withInputAck(snapshot: BattleSnapshot): BattleSnapshot {
    const inputSessions: [string | null, string | null] = [null, null];
    const lastProcessedInputSeq: [number, number] = [0, 0];
    const lastProcessedInputTick: [number, number] = [0, 0];
    for (const { slot, input } of this.seats.values()) {
      inputSessions[slot] = input.id;
      lastProcessedInputSeq[slot] = input.lastProcessed;
      lastProcessedInputTick[slot] = input.lastProcessedTick;
    }
    return { ...snapshot, inputSequenceVersion, inputSessions, lastProcessedInputSeq, lastProcessedInputTick, movementPredictionVersion };
  }

  private liveSnapshot(cues: PresentationCue[]): BattleSnapshot {
    const snapshot = this.withInputAck(this.snapshot(cues));
    // Seed only at a boundary without an accepted, unapplied move or jump.
    if (!snapshot.result && snapshot.pauseMs === undefined && snapshot.canMove && snapshot.activeSlot >= 0 &&
        !this.pendingInput && !this.input.jump) {
      const remainingTicks = Math.max(0, this.inputExpires - snapshot.tick);
      snapshot.movementPrediction = {
        fighter: this.physics.fighterAt(snapshot.activeSlot).exportMovementState(),
        heldDirection: remainingTicks > 0 ? this.input.direction : 0,
        remainingTicks,
      };
    }
    return snapshot;
  }

  private snapshot(cues: PresentationCue[]): BattleSnapshot {
    const { core } = this.rules;
    const { playerId, phase, remaining, wind } = core.turn;
    const { weapon, character } = this.physics;
    const now = performance.now();
    const pauseMs = this.paused && !core.result
      ? Math.max(0, ...Array.from(this.seats.values(), (seat) => seat.ready || seat.expired ? 0 : (seat.deadline ?? now) - now))
      : undefined;
    return {
      sequence: ++this.snapshotSequence, tick: this.tick, turn: this.turn, pauseMs: this.onlinePauseMs ?? pauseMs, activeSlot: core.participants.players.findIndex(({ id }) => id === playerId),
      phase, remaining, wind, result: core.result, canMove: core.canMove, canAim: core.canControl && character.canAim,
      angle: weapon.aim.angle, power: weapon.power, terrainRevision: this.revision, terrainHash: this.hash,
      fighters: core.participants.fighters.map(({ id }, slot) => {
        const actor = this.physics.fighterAt(slot);
        return { ...actor.position, ...actor.animationFrame(1, timestep, actor === character),
          visible: actor.visible, canAim: actor.canAim, hp: core.health.hp(id) };
      }),
      projectiles: [...weapon.projectiles.poses(1)], cues,
    };
  }

  private saveCheckpoint(finishReason?: FinishReason) {
    if (this.inviteId) return;
    const revision = ++this.checkpointRevision;
    try {
      const { core } = this.rules;
      const { players, fighters } = core.participants;
      const activeSlot = players.findIndex(({ id }) => id === core.turn.playerId);
      const winnerId = core.result && 'winnerId' in core.result ? core.result.winnerId : null;
      const winnerSlot = players.findIndex(({ id }) => id === winnerId);
      const actors = fighters.map((_, slot) => this.physics.fighterAt(slot));
      const { weapon } = this.physics;
      const { columns, rows, chunkSize } = this.terrain;
      this.checkpoints.enqueue({
        battleId: this.battleId, matchType: this.roomName === privateDuelRoom ? 'private' : 'random',
        createdAt: this.createdAt, revision, turnNumber: this.turnNumber,
        participants: [players[0].id, players[1].id],
        activePlayer: activeSlot === -1 ? null : activeSlot, winner: winnerSlot === -1 ? null : winnerSlot,
        finishedAt: finishReason ? new Date() : undefined, finishReason,
        terrain: {
          revision: this.revision, hash: this.hash, columns, rows, chunkSize,
          // TerrainState replaces a chunk's rings on change. Capture the references at this revision.
          chunks: Array.from(this.terrain.solidChunks(), ({ column, row, remaining }) => ({ column, row, remaining })),
        },
        state: {
          map: { id: this.mapId, version: this.mapVersion, width: this.physics.arenaWidth, height: this.physics.arenaHeight },
          status: finishReason ? 'finished' : 'active',
          result: finishReason ? { winnerId, reason: finishReason } : null,
          turn: { ...core.turn.checkpointState(), number: this.turnNumber, slot: activeSlot === -1 ? null : activeSlot },
          tick: this.tick,
          activeFighterSlot: actors.indexOf(this.physics.character),
          fighters: fighters.map(({ id, ownerId }, slot) => ({
            id, ownerId, slot, hp: core.health.hp(id), ...actors[slot].checkpointState(),
          })),
          weapon: weapon.checkpointState((actor) => actors.indexOf(actor)),
          projectiles: weapon.projectiles.checkpointState((handle) => actors.findIndex((actor) => actor.colliderHandle === handle)),
          input: { ...this.input, remainingTicks: Math.max(0, this.inputExpires - this.tick) },
        },
      });
    } catch {
      console.error(`[postgres] Не удалось сформировать снимок. Бой ${this.battleId}, ревизия ${revision}.`);
    }
  }

  private publish(finishReason?: FinishReason) {
    if (this.rules.finished && !this.ended) {
      const result = this.rules.core.result;
      this.saveCheckpoint(finishReason ?? (result && 'draw' in result ? 'draw' : 'knockout'));
    }
    if (this.rules.finished) this.discardMovement();
    this.broadcast('snapshot', this.liveSnapshot(this.cues.splice(0)));
    if (this.rules.finished) {
      this.ended = true;
      this.metrics?.stop(this.roomId);
    }
  }

  onDispose() {
    if (this.inviteId) releaseCreatorRoom(this.inviteId);
    this.unsubscribeTerrain?.();
    this.physics?.dispose();
    this.terrain?.dispose();
    this.metrics?.disposed(this.roomId);
  }
}

// Only the authenticated HTTP endpoint can issue a creator seat.
export class CreatorRoom extends DuelRoom {
  static async onAuth(): Promise<never> { throw Error('Откройте дуэль из игры.'); }
}
