import { randomBytes, randomUUID } from 'node:crypto';
import { ClientState, matchMaker, Room } from '@colyseus/core';
import type { Client } from '@colyseus/core';
import { WebSocketClient } from '@colyseus/ws-transport';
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
import { encodeChunk, terrainHash } from '../src/network/terrain-sync';
import {
  duelConnectionReplacedCloseCode, duelJoinTimeoutMs, inputSequenceVersion, inviteExpiredCloseCode,
  movementInputLifetimeTicks, movementPredictionVersion, snapshotIntervalMs,
} from '../src/network/protocol';
import type { BattleSnapshot, MatchInfo, TerrainRevision, TerrainHash, TerrainUpdate } from '../src/network/protocol';

import type { Pool } from 'pg';
import { inspectDuelStart, returnDeadline, rememberDisconnect, clearReturn, loadCreatorDuel, releaseCreatorRoom, type DuelProfile } from './creator-duel';
import { duelConfig as onlineConfig, type DuelResult } from '../src/network/duel-config';

interface RoomOptions {
  pool: Pool;
  inviteId?: string;
  arenas: ReadonlyMap<MapId, SolidSource>;
  polygons: TerrainPolygons;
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

interface JoinAttempt {
  slot: number;
  order: number;
  profile: DuelProfile;
  lastSync: number;
  reserved: boolean;
  client?: Client;
  timeout?: ReturnType<Room['clock']['setTimeout']>;
}

interface Seat {
  client: Client;
  lastPresence?: number;
  slot: number;
  ready: boolean;
  lastSync: number;
  input: InputSession;
}
const participantCount = 2;
const attemptsPerSlot = 2;
const idle: CharacterCommand = { direction: 0 };
const stepMs = timestep * 1000;
const snapshotSteps = Math.round(snapshotIntervalMs / stepMs);
type PlayedDuelResult = Exclude<DuelResult, { kind: string }>;

export class CreatorRoom extends Room {
  // Only the authenticated HTTP endpoint can issue a seat.
  static async onAuth(): Promise<never> { throw Error('Откройте дуэль из игры.'); }

  // Colyseus counts sockets and reservations. Only promoted sessions occupy gameplay slots.
  maxClients = participantCount * (1 + attemptsPerSlot);
  maxMessagesPerSecond = 80;
  private markingStart = false;
  private inviteId!: string;
  private pool!: Pool;
  private profiles!: Awaited<ReturnType<typeof loadCreatorDuel>>['profiles'];
  private confirmedResult?: PlayedDuelResult;
  private readonly seats = new Map<string, Seat>();
  private readonly joinAttempts = new Map<string, JoinAttempt>();
  private readonly lastActivated = [0, 0];
  private readonly cues: PresentationCue[] = [];
  private terrain!: TerrainState;
  private physics!: BattlePhysics;
  private rules!: DuelRules;
  private started = false;
  private tick = 0;
  private snapshotSequence = 0;
  private turn = 0;
  private revision: TerrainRevision = 0;
  private hash: TerrainHash = '';
  private input = idle;
  private inputExpires = 0;
  private pendingInput?: InputSession;
  private unsubscribeTerrain?: () => void;
  private inviteTimeout?: ReturnType<Room['clock']['setTimeout']>;
  private mapId!: MapId;

  async onCreate({ arenas, polygons, inviteId, pool }: RoomOptions) {
    if (!inviteId || !pool) throw Error('Нет приглашения.');
    this.inviteId = inviteId;
    this.pool = pool;
    await this.setPrivate();
    const duel = await loadCreatorDuel(pool, inviteId);
    this.inviteTimeout = this.clock.setTimeout(() => {
      if (!this.started) void this.disconnect(inviteExpiredCloseCode);
    }, Math.max(0, duel.expiresAt - Date.now()));
    this.profiles = duel.profiles;

    // The invite UUID fixes the map and spawn draw when an unstarted room is reopened.
    let seed = parseInt(inviteId.slice(0, 8), 16);
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    this.mapId = randomMapId(random);
    const source = arenas.get(this.mapId);
    if (!source) throw Error(`Геометрия карты ${this.mapId} недоступна.`);
    this.terrain = new TerrainState(polygons, source);
    this.hash = terrainHash(this.terrain);
    this.physics = new BattlePhysics(rapier, this.terrain, maps[this.mapId],
      (cue) => this.cues.push(cue), (...args) => new CharacterController(...args));
    this.rules = new DuelRules(this.physics, { ...duelConfig, turnSeconds: onlineConfig.liveTurnSeconds }, randomUUID, (event) => {
      if (event.damage) this.cues.push({ type: 'damage' });
      if (event.dead) this.cues.push({ type: 'death' });
    }, (phase) => {
      if (phase === 'TURN_START' && this.rules.core.canControl) this.cues.push({ type: 'turn-start' });
    });
    this.physics.resetScenario(2, this.rules, random);
    this.physics.weapon.aim.setDegrees(12);
    this.unsubscribeTerrain = this.terrain.onChange(({ chunks }) => {
      this.revision++;
      this.hash = terrainHash(this.terrain);
      this.broadcast('terrain', { revision: this.revision, hash: this.hash, full: false,
        chunks: chunks.map(encodeChunk) } satisfies TerrainUpdate);
    });
    this.onMessage('info', (client) => this.sendInfo(client));
    this.onMessage('presence', (client, visible) => {
      const seat = this.seats.get(client.sessionId);
      if (seat?.client !== client || seat.lastPresence === undefined || typeof visible !== 'boolean' || this.rules.finished) return;
      seat.lastPresence = Date.now();
      if (!visible) this.markAway(seat);
      else if (!seat.ready) this.ready(client);
    });
    this.clock.setInterval(() => {
      if (!this.started && this.clients.length) void this.tryStart();
      for (const seat of this.seats.values()) {
        if (seat.lastPresence !== undefined && Date.now() - seat.lastPresence >= 8000) this.markAway(seat);
      }
    }, 1000);
    this.onMessage('ready', (client) => this.ready(client));
    this.onMessage('terrain-request', (client) => this.sendTerrain(client));
    this.onMessage('input', (client, payload: unknown) => this.receive(client, payload));
    this.setFixedTimestep(() => this.advance(), 60);
  }

  async reserveParticipant(listing: Awaited<ReturnType<typeof matchMaker.createRoom>>, slot: number, order: number, profile: DuelProfile) {
    for (const [id, attempt] of this.joinAttempts) {
      if (attempt.reserved && !attempt.client && !this.hasReservedSeat(id)) this.joinAttempts.delete(id);
    }
    const pending = [...this.joinAttempts.values()].filter(attempt => attempt.slot === slot).length;
    if (pending >= attemptsPerSlot || this.hasReachedMaxClients()) return;
    const sessionId = randomUUID();
    const attempt: JoinAttempt = { slot, order, profile, lastSync: -Infinity, reserved: false };
    this.joinAttempts.set(sessionId, attempt);
    try {
      const reservation = await matchMaker.reserveSeatFor(listing, {}, { sessionId });
      attempt.reserved = true;
      return reservation;
    } catch (error) {
      this.joinAttempts.delete(sessionId);
      throw error;
    }
  }

  onJoin(client: Client) {
    const attempt = this.joinAttempts.get(client.sessionId);
    if (!attempt) throw Error('Нет подтверждённого места в поединке.');
    client.reconnectionToken = randomBytes(32).toString('base64url');
    attempt.client = client;
    attempt.timeout = this.clock.setTimeout(() => {
      this.removeAttempt(client);
      client.leave();
    }, duelJoinTimeoutMs);
  }

  onDrop(client: Client) { this.removeClient(client); }

  onLeave(client: Client) { this.removeClient(client); }

  private removeAttempt(client: Client) {
    const attempt = this.joinAttempts.get(client.sessionId);
    if (attempt?.client !== client) return;
    attempt.timeout?.clear();
    this.joinAttempts.delete(client.sessionId);
  }

  private removeClient(client: Client) {
    this.removeAttempt(client);
    const seat = this.seats.get(client.sessionId);
    if (seat?.client !== client) return;
    this.seats.delete(client.sessionId);
    this.markAway(seat);
  }

  private activate(client: Client, attempt: JoinAttempt) {
    const { slot, order, profile } = attempt;
    if (order <= this.lastActivated[slot]) {
      this.removeAttempt(client);
      client.leave(duelConnectionReplacedCloseCode);
      return;
    }

    const previous = [...this.seats.values()].find(seat => seat.slot === slot);
    // Older clients can still join free slots. A takeover requires terrain preparation.
    if (previous?.ready && attempt.lastSync === -Infinity) {
      this.removeAttempt(client);
      client.leave();
      return;
    }
    const seat: Seat = { client, slot, ready: false, lastSync: attempt.lastSync, input: inputSession() };
    this.removeAttempt(client);
    this.lastActivated[slot] = order;
    if (previous) {
      this.seats.delete(previous.client.sessionId);
      if (this.rules.core.turn.playerId === this.rules.core.participants.players[slot].id) {
        this.discardMovement();
        this.physics.weapon.cancelCharge();
      }
    }
    this.seats.set(client.sessionId, seat);
    previous?.client.leave(duelConnectionReplacedCloseCode);
    for (const pending of this.joinAttempts.values()) {
      if (pending.slot === slot && pending.order < order && pending.client) {
        this.removeAttempt(pending.client);
        pending.client.leave(duelConnectionReplacedCloseCode);
      }
    }

    const oldProfile = this.profiles[slot];
    if (oldProfile.name !== profile.name || oldProfile.xp !== profile.xp || oldProfile.avatarUrl !== profile.avatarUrl) {
      this.profiles[slot] = profile;
      this.broadcast('duel-profiles', this.matchInfo(slot).players);
    }
    return seat;
  }

  private markAway(seat: Seat) {
    if (!seat.ready || this.rules.finished) return;
    seat.ready = false;
    if (!this.started) return;
    rememberDisconnect(this.inviteId, seat.slot);
    this.discardMovement();
    if (this.rules.core.participants.players[seat.slot].id === this.rules.core.turn.playerId) {
      this.physics.weapon.cancel();
    }
    this.sendSnapshot(this.liveSnapshot([]));
  }

  private sendInfo(client: Client) {
    const session = this.seats.get(client.sessionId) ?? this.joinAttempts.get(client.sessionId);
    if (session?.client !== client) return;
    client.send('info', this.matchInfo(session.slot));
  }

  private matchInfo(slot: number): MatchInfo {
    const { players, fighters } = this.rules.core.participants;
    return { mapId: this.mapId, slot, players: players.map((player, index) => ({ ...player, ...this.profiles[index] })),
      fighters, maxHp: duelConfig.maxHp, prepareTerrainBeforeReady: true };
  }

  private sendTerrain(client: Client) {
    const session = this.seats.get(client.sessionId) ?? this.joinAttempts.get(client.sessionId);
    const now = performance.now();
    if (session?.client !== client || now - session.lastSync < 1000) return;
    session.lastSync = now;
    client.send('terrain', { revision: this.revision, hash: this.hash, full: true,
      chunks: Array.from(this.terrain.solidChunks(), encodeChunk) } satisfies TerrainUpdate);
  }

  private ready(client: Client) {
    if (client.state !== ClientState.JOINED || !(client instanceof WebSocketClient) || client.readyState !== 1) return;
    const attempt = this.joinAttempts.get(client.sessionId);
    let seat = this.seats.get(client.sessionId);
    const session = seat ?? attempt;
    if (session?.client !== client) return;
    const deadline = returnDeadline(this.inviteId, session.slot);
    if (deadline !== undefined && Date.now() >= deadline) { client.leave(); return; }
    if (!seat && attempt) seat = this.activate(client, attempt);
    if (!seat) return;
    seat.lastPresence = Date.now();
    clearReturn(this.inviteId, seat.slot);
    seat.ready = true;
    this.sendTerrain(client);
    if (!this.rules.finished || this.confirmedResult) client.send('snapshot', this.liveSnapshot([]));
    if (!this.started) void this.tryStart();
  }

  private async tryStart() {
    if (this.started || this.markingStart) return;
    const bothReady = () => this.seats.size === 2 && [...this.seats.values()].every(seat => seat.ready);
    this.markingStart = true;
    try {
      const status = await inspectDuelStart(this.pool, this.inviteId, bothReady);
      if (status.expired) { await this.disconnect(inviteExpiredCloseCode); return; }
      for (const client of this.clients) {
        const slot = this.seats.get(client.sessionId)?.slot;
        if (slot !== undefined) client.send('duel-busy', {
          current: status.busy?.[slot] ?? null, opponent: !!status.busy?.[1 - slot],
        });
      }
      if (!status.start) return;
      this.inviteTimeout?.clear();
    } catch {
      void this.disconnect();
      return;
    } finally { this.markingStart = false; }
    // A client can leave while PostgreSQL is committing the start.
    for (const slot of [0, 1]) {
      if (![...this.seats.values()].some(seat => seat.slot === slot && seat.ready)) {
        rememberDisconnect(this.inviteId, slot);
      }
    }
    this.started = true;
    this.autoDispose = false;
    this.publish();
  }

  private receive(client: Client, payload: unknown) {
    if (!payload || typeof payload !== 'object') return;
    const seat = this.seats.get(client.sessionId);
    if (seat?.client !== client) return;
    const command = payload as Record<string, unknown>;
    if (command.type === 'move') {
      this.receiveMovement(seat, command);
      return;
    }
    if (command.type !== 'surrender' && !this.acceptsInput(seat)) return;
    const { core } = this.rules;
    const fighter = core.participants.fighters[seat.slot];
    if (command.characterId !== fighter.id) return;
    if (command.type === 'surrender') return this.receiveSurrender(seat);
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

  private receiveSurrender(seat: Seat) {
    const { core } = this.rules;
    if (!this.started || !seat.ready || this.rules.finished || core.turn.phase === 'BATTLE_START') return false;

    const now = Date.now();
    const opponentDeadline = returnDeadline(this.inviteId, 1 - seat.slot);
    if (opponentDeadline !== undefined && opponentDeadline <= now) {
      // The disconnect wins this race. Let the current turn resolve under the usual pause rules.
      this.waitForOnlinePlayers(now);
      return true;
    }

    if (!this.rules.surrender(core.participants.players[seat.slot].id)) return false;
    this.tick++;
    this.finishBattle();
    return true;
  }

  private acceptsInput(seat: Seat) {
    return this.started && !this.rules.finished && seat.ready && this.onlinePauseMs === undefined;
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
    if (!this.started || this.rules.finished || this.waitForOnlinePlayers()) return;
    this.tick++;
    const previous = this.rules.core.turn.playerId;
    let consumedInput = false;
    this.physics.fixedStep(() => {
      consumedInput = true;
      const input = this.tick <= this.inputExpires ? this.input : idle;
      this.input = { direction: input.direction };
      return input;
    });
    if (consumedInput) this.finishPendingInput();
    const changedTurn = previous !== this.rules.core.turn.playerId;
    if (changedTurn || this.rules.finished) this.turn++;
    if (this.rules.finished) {
      this.finishBattle();
      return;
    }
    if (changedTurn) this.discardMovement();
    if (changedTurn || this.tick % snapshotSteps === 0) this.publish();
  }

  private get onlinePauseMs() {
    if (this.rules.finished) return;
    const deadlines = [0, 1].map(slot => returnDeadline(this.inviteId, slot)).filter((v): v is number => v !== undefined);
    if (deadlines.length) return Math.max(0, Math.max(...deadlines) - Date.now());
  }

  private waitForOnlinePlayers(now = Date.now()) {
    if (this.onlinePauseMs === undefined) return false;
    const phase = this.rules.core.turn.phase;
    if (['RETREAT', 'PROJECTILE_FLIGHT', 'PHYSICS_SETTLING', 'TURN_END'].includes(phase)) return false;
    const expired = [0, 1].filter(slot => (returnDeadline(this.inviteId, slot) ?? Infinity) <= now);
    if (expired.length === 2) {
      this.rules.core.result = { draw: true };
      this.rules.core.turn.finish();
    } else if (expired.length && [...this.seats.values()].some(seat => seat.ready && seat.slot !== expired[0])) {
      this.rules.surrender(this.rules.core.participants.players[expired[0]].id);
    } else return true;
    this.tick++;
    this.finishBattle();
    return true;
  }

  private finishBattle() {
    const { result, participants } = this.rules.core;
    if (!result) return;
    this.discardMovement();
    const winnerSlot = 'winnerId' in result ? participants.players.findIndex(player => player.id === result.winnerId) : null;
    const rewards = winnerSlot === null ? undefined : participants.players.map((_, slot) => slot === winnerSlot
      ? onlineConfig.rewards.winner : onlineConfig.rewards.loser);
    void this.saveBattleResult({ winnerSlot, rewards });
  }

  private async saveBattleResult(summary: PlayedDuelResult) {
    const [creator, opponent] = summary.rewards ?? [];
    try {
      const { rows: [result] } = await this.pool.query<{ confirmed: boolean }>(`WITH saved AS (
        UPDATE duel_invites SET battle_result=$2
        WHERE battle_id=$1 AND started_at IS NOT NULL AND battle_result IS NULL
        RETURNING creator_id, opponent_id
      ), credited AS (
        UPDATE players p SET
          xp=p.xp+CASE WHEN p.id=s.creator_id THEN $3::int ELSE $5::int END,
          coins=p.coins+CASE WHEN p.id=s.creator_id THEN $4::int ELSE $6::int END
        FROM saved s WHERE $3::int IS NOT NULL AND p.id IN (s.creator_id,s.opponent_id)
      )
      SELECT EXISTS (SELECT 1 FROM saved) OR EXISTS (
        SELECT 1 FROM duel_invites WHERE battle_id=$1 AND battle_result=$2
      ) AS confirmed`,
      [this.inviteId, summary, creator?.xp, creator?.coins, opponent?.xp, opponent?.coins]);
      // A retry after a lost response can confirm the same committed result without crediting again.
      if (!result.confirmed) { await this.disconnect(); return; }
    } catch (error) {
      console.error('Ошибка сохранения результата дуэли', error);
      this.clock.setTimeout(() => void this.saveBattleResult(summary), 1500);
      return;
    }
    this.confirmedResult = summary;
    this.publish();
    this.autoDispose = true;
    if (!this.clients.length) void this.disconnect();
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
    return {
      sequence: ++this.snapshotSequence, tick: this.tick, turn: this.turn, pauseMs: this.onlinePauseMs, activeSlot: core.participants.players.findIndex(({ id }) => id === playerId),
      phase, remaining, wind, result: core.result, rewards: this.confirmedResult?.rewards,
      canMove: core.canMove, canAim: core.canControl && character.canAim,
      angle: weapon.aim.angle, power: weapon.power, terrainRevision: this.revision, terrainHash: this.hash,
      fighters: core.participants.fighters.map(({ id }, slot) => {
        const actor = this.physics.fighterAt(slot);
        return { ...actor.position, ...actor.animationFrame(1, timestep, actor === character),
          visible: actor.visible, canAim: actor.canAim, hp: core.health.hp(id) };
      }),
      projectiles: [...weapon.projectiles.poses(1)], cues,
    };
  }

  private sendSnapshot(snapshot: BattleSnapshot) {
    // An unready connection must not bind its input history to another session's ACK.
    for (const { client } of this.seats.values()) client.send('snapshot', snapshot);
  }

  private publish() {
    this.sendSnapshot(this.liveSnapshot(this.cues.splice(0)));
  }

  onDispose() {
    releaseCreatorRoom(this.inviteId);
    this.unsubscribeTerrain?.();
    this.physics?.dispose();
    this.terrain?.dispose();
  }
}
