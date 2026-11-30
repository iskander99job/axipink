import type { LanDiagnostics } from './lan-diagnostics';
import type { LanMetrics } from '../src/network/lan-metrics';
import { TimedTerrain } from './load/server-metrics';
import type { ServerMetrics } from './load/server-metrics';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { BattleCheckpoint, BattleStore } from './battle-store';
import { ErrorCode, Room, ServerError } from '@colyseus/core';
import type { Client } from '@colyseus/core';
import * as rapier from '@dimforge/rapier2d-compat';
import map from '../src/assets/geometry-map/map_config.json';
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
import { inviteLifetimeMs, reconnectSeconds, snapshotIntervalMs } from '../src/network/protocol';
import type { BattleSnapshot, MatchInfo, TerrainRevision, TerrainHash, TerrainUpdate } from '../src/network/protocol';

export interface BattleRecovery { state: BattleCheckpoint; keys: [string, string] }
interface RoomOptions {
  source: SolidSource;
  polygons: TerrainPolygons;
  metrics?: ServerMetrics;
  privateInvite: boolean;
  store?: BattleStore;
  diagnostics?: LanDiagnostics;
  takeRecovery: (ticket: unknown) => BattleRecovery | undefined;
  recoveryTicket?: string;
}
interface Seat { slot: number; ready: boolean; lastSync: number; deadline?: number; expired?: boolean }
const idle: CharacterCommand = { direction: 0 };
const stepMs = timestep * 1000;
const snapshotSteps = Math.round(snapshotIntervalMs / stepMs);

export class DuelRoom extends Room {
  maxClients = 2;
  maxMessagesPerSecond = 80;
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
  private revision: TerrainRevision = 0;
  private hash: TerrainHash = '';
  private input = idle;
  private inputExpires = 0;
  private unsubscribeTerrain?: () => void;

  private battleId: string = randomUUID();
  private turnNumber = 1;
  private checkpointRevision = 0;
  private store?: BattleStore;
  private recoveryKeys?: BattleRecovery['keys'];
  private shuttingDown = false;
  private saveFenced = false;
  private restoredResult = false;
  private pendingSave = Promise.resolve();
  private inviteTimeout?: ReturnType<Room['clock']['setTimeout']>;
  private metrics?: ServerMetrics;
  private diagnostics?: LanDiagnostics;
  private lanMetrics?: LanMetrics;
  private lastStepAt?: number;
  private lastSnapshotAt?: number;
  onUncaughtException?: Room['onUncaughtException'];

  async onCreate({ source, polygons, metrics, privateInvite, store, diagnostics, takeRecovery, recoveryTicket }: RoomOptions) {
    this.store = store;
    const recovery = takeRecovery(recoveryTicket);
    if (recovery) {
      this.recoveryKeys = recovery.keys;
      this.autoDispose = false;
    }
    if (privateInvite) {
      const expiresAt = Date.now() + inviteLifetimeMs;
      this.roomId = `invite-${expiresAt}-${randomBytes(16).toString('hex')}`;
      await this.setPrivate();
      this.inviteTimeout = this.clock.setTimeout(() => void this.disconnect(), inviteLifetimeMs);
    }
    this.metrics = metrics;
    if (metrics) {
      this.onUncaughtException = (error, method) => {
        metrics.error(method);
        console.error(error);
      };
    }
    this.terrain = metrics ? new TimedTerrain(polygons, source, metrics) : new TerrainState(polygons, source);
    metrics?.created(this.roomId);
    this.hash = terrainHash(this.terrain);
    this.physics = new BattlePhysics(rapier, this.terrain, map.worldWidth, map.worldHeight,
      (cue) => {
        if (cue.type === 'explosion') metrics?.explosion(this.roomId);
        if (cue.type === 'rocket-shot') metrics?.shot();
        this.cues.push(cue);
      }, (...args) => new CharacterController(...args));
    this.rules = new DuelRules(this.physics, duelConfig, randomUUID, (event) => {
      if (event.damage) this.cues.push({ type: 'damage' });
      if (event.dead) this.cues.push({ type: 'death' });
    }, (phase) => {
      if (phase === 'TURN_START' && this.rules.core.canControl) this.cues.push({ type: 'turn-start' });
    }, recovery?.state);
    if (recovery) this.restoreCheckpoint(recovery.state);
    this.diagnostics = diagnostics;
    this.lanMetrics = diagnostics?.room(this.roomId, () => ({
      tick: this.tick, sequence: this.snapshotSequence, paused: this.paused, phase: this.rules.core.turn.phase,
      projectiles: this.physics.weapon.projectiles.count,
    }));
    this.unsubscribeTerrain = this.terrain.onChange(({ chunks, differenceMs }) => {
      this.lanMetrics?.add('terrainClipperMs', differenceMs);
      const startedAt = this.lanMetrics && performance.now();
      this.revision++;
      this.hash = terrainHash(this.terrain);
      this.measure('terrainHashMs', startedAt);
      const encodeAt = this.lanMetrics && performance.now();
      const update: TerrainUpdate = { revision: this.revision, hash: this.hash, full: false, chunks: chunks.map(encodeChunk) };
      this.measure('terrainDeltaBuildMs', encodeAt);
      const sendAt = this.lanMetrics && performance.now();
      this.broadcast('terrain', update);
      this.measure('terrainDeltaSendMs', sendAt);
    });
    this.onMessage('info', (client) => this.sendInfo(client));
    this.onMessage('ready', (client) => this.ready(client));
    this.onMessage('restored', (client, state) => this.restored(client, state));
    this.onMessage('terrain-request', (client) => this.sendTerrain(client));
    this.onMessage('input', (client, payload: unknown) => this.receive(client, payload));
    this.setFixedTimestep(() => this.advance(), 60);
  }

  onJoin(client: Client, options?: { recoveryKey?: string }) {
    const occupied = [...this.seats.values()];
    const slot = this.recoveryKeys
      ? this.recoveryKeys.findIndex((key) => key === options?.recoveryKey)
      : occupied.some((seat) => seat.slot === 0) ? 1 : 0;
    if (slot < 0 || occupied.some((seat) => seat.slot === slot)) {
      throw new ServerError(ErrorCode.AUTH_FAILED, 'Недействительная ссылка восстановления.');
    }
    client.reconnectionToken = randomBytes(32).toString('base64url');
    this.seats.set(client.sessionId, { slot, ready: false, lastSync: -Infinity });
  }

  onDrop(client: Client) {
    const seat = this.seats.get(client.sessionId);
    if (this.shuttingDown || !this.started || this.ended || !seat || seat.expired) return;
    const now = performance.now();
    seat.ready = false;
    seat.deadline ??= now + reconnectSeconds * 1000;
    const remaining = (seat.deadline - now) / 1000;
    if (remaining <= 0) return;
    this.metrics?.stop(this.roomId);
    this.input = idle;
    this.inputExpires = 0;
    this.physics.weapon.cancel();
    this.turn++;
    // Colyseus retains the session and reserves its place while the socket is absent.
    void this.allowReconnection(client, remaining).catch(() => {});
    this.publish();
  }

  onReconnect(client: Client) {
    client.reconnectionToken = randomBytes(32).toString('base64url');
    const seat = this.seats.get(client.sessionId);
    if (seat) seat.lastSync = -Infinity;
  }

  onLeave(client: Client) {
    const seat = this.seats.get(client.sessionId);
    if (this.shuttingDown || !seat) return;
    if (!this.started || this.ended) {
      this.seats.delete(client.sessionId);
      if (!this.started && this.inviteTimeout && !this.recoveryKeys && seat.slot === 0) void this.disconnect();
      return;
    }
    seat.ready = false;
    seat.expired = true;
    this.resolveAbsences();
    if (!this.ended) this.publish();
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
      void this.disconnect();
    } else if (seats.some((seat) => seat.ready)) {
      this.rules.surrender(this.rules.core.participants.players[expired.slot].id);
      this.publish();
    }
  }

  private get paused() { return [...this.seats.values()].some((seat) => !seat.ready); }

  private sendInfo(client: Client) {
    const seat = this.seats.get(client.sessionId);
    if (!seat) return;
    const { players, fighters } = this.rules.core.participants;
    client.send('info', { slot: seat.slot, players, fighters, maxHp: duelConfig.maxHp } satisfies MatchInfo);
  }

  private sendTerrain(client: Client) {
    const seat = this.seats.get(client.sessionId);
    const now = performance.now();
    if (!seat || now - seat.lastSync < 1000) return;
    seat.lastSync = now;
    const update: TerrainUpdate = { revision: this.revision, hash: this.hash, full: true,
      chunks: Array.from(this.terrain.solidChunks(), encodeChunk) };
    this.measure('terrainFullBuildMs', now);
    const sendAt = this.lanMetrics && performance.now();
    client.send('terrain', update);
    this.measure('terrainFullSendMs', sendAt);
  }

  private ready(client: Client) {
    const seat = this.seats.get(client.sessionId);
    if (!seat) return;
    if (this.started) {
      this.sendTerrain(client);
      this.sendSnapshot([], client);
      return;
    }
    seat.ready = true;
    if (this.seats.size !== 2 || [...this.seats.values()].some((entry) => !entry.ready)) return;
    this.started = true;
    this.inviteTimeout?.clear();
    this.inviteTimeout = undefined;
    this.metrics?.start(this.roomId);
    void this.lock();
    if (this.recoveryKeys) {
      this.autoDispose = true;
      this.recoveryKeys = undefined;
    } else {
      this.physics.resetScenario(2, this.rules);
      this.physics.weapon.aim.setDegrees(12);
    }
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
      this.sendSnapshot([], client);
      return;
    }
    seat.ready = true;
    seat.deadline = undefined;
    if (!this.paused) this.metrics?.start(this.roomId);
    this.resolveAbsences();
    if (!this.ended) this.publish();
  }

  private receive(client: Client, payload: unknown) {
    if (!this.started || this.ended || this.paused || !payload || typeof payload !== 'object') return;
    const seat = this.seats.get(client.sessionId);
    if (!seat) return;
    const command = payload as Record<string, unknown>;
    const { core } = this.rules;
    const fighter = core.participants.fighters[seat.slot];
    if (command.characterId !== fighter.id) return;
    if (command.type === 'surrender') {
      if (this.rules.surrender(fighter.ownerId)) this.publish();
      return;
    }
    if (command.turn !== this.turn || fighter.ownerId !== core.turn.playerId) return;
    const dispatch = (action: Parameters<DuelRules['command']>[0]) =>
      this.rules.dispatch({ ...action, playerId: fighter.ownerId, characterId: fighter.id });
    const { weapon, character } = this.physics;
    switch (command.type) {
      case 'move': {
        const { direction, jump } = command;
        if (direction !== -1 && direction !== 0 && direction !== 1) return;
        if (jump !== undefined && jump !== 'jump' && jump !== 'backflip') return;
        if (!dispatch({ type: 'MOVE', direction, jump })) return;
        this.input = { direction, jump: jump ?? this.input.jump };
        this.inputExpires = this.tick + 15;
        break;
      }
      case 'aim':
      case 'release':
      case 'fire': {
        if (weapon.toolPose) {
          if (command.type === 'fire' && core.turn.phase === 'FIRING') weapon.fire(character);
          return;
        }
        if (command.type !== 'aim' && !core.canControl) return;
        const { angle } = command;
        if (typeof angle !== 'number' || !(Math.abs(angle) <= Math.PI) || !dispatch({ type: 'AIM', angle })) return;
        weapon.aim.setDegrees(angle * 180 / Math.PI);
        if (command.type === 'release') weapon.release();
        if (command.type === 'fire') weapon.fire(character);
        break;
      }
      case 'equip':
        if (typeof command.weapon === 'string') weapon.equip(character, command.weapon);
        break;
      case 'charge':
        if (dispatch({ type: 'CHARGE' })) weapon.hold(character);
        break;
      case 'cancel':
        if (core.canControl) weapon.cancel();
        break;
    }
  }

  private advance() {
    if (!this.started || this.ended) return;
    if (this.paused) {
      this.lastStepAt = this.lastSnapshotAt = undefined;
      this.resolveAbsences();
      return;
    }
    this.tick++;
    const { playerId: previous, phase } = this.rules.core.turn;
    const start = (this.metrics || this.lanMetrics) && performance.now();
    if (this.lanMetrics && start !== undefined) {
      if (this.lastStepAt !== undefined) this.lanMetrics.add('stepIntervalMs', start - this.lastStepAt);
      this.lastStepAt = start;
    }
    this.physics.fixedStep(() => {
      const input = this.tick <= this.inputExpires ? this.input : idle;
      this.input = { direction: input.direction };
      return input;
    });
    if (start !== undefined) {
      const stepMs = performance.now() - start;
      this.metrics?.step(stepMs);
      this.lanMetrics?.add('physicsStepMs', stepMs);
    }
    if (previous !== this.rules.core.turn.playerId) {
      this.input = idle;
      this.turn++;
      this.metrics?.turn();
    }
    if (phase === 'TURN_END' && !this.rules.finished) {
      this.turnNumber++;
      this.saveCheckpoint();
    }
    if (this.tick % snapshotSteps === 0 || this.rules.finished) this.publish();
  }

  private restoreCheckpoint(state: BattleCheckpoint) {
    const { core } = this.rules;
    this.battleId = state.battleId;
    this.turnNumber = state.turnNumber;
    this.checkpointRevision = state.revision;
    this.turn = state.turnNumber;
    this.physics.resetScenario(state.actors.length, this.rules, state.actors);
    this.hash = applyTerrainUpdate(this.terrain, state.terrain);
    if (this.hash !== state.terrain.hash) throw Error('Грунт в сохранении несовместим с картой.');
    this.revision = state.terrain.revision;
    const { weapon } = this.physics;
    state.actors.forEach(({ hp, loadout, motion }, slot) => {
      const actor = this.physics.fighterAt(slot);
      const fighter = core.participants.fighters[slot];
      core.health.damage(fighter.id, duelConfig.maxHp - hp);
      if (hp === 0) actor.kill();
      else actor.restoreMotion(motion);
      const inventory = weapon.loadout(actor);
      inventory.selected = loadout.selected;
      Object.assign(inventory.ammo, loadout.ammo);
    });
    core.result = state.result;
    this.restoredResult = !!state.result;
    core.turn.restoreAtStart(state.activePlayerId, state.wind, !!state.result);
    this.physics.selectCharacter(core.participants.players.findIndex(({ id }) => id === state.activePlayerId));
    weapon.aim.setDegrees(state.angle * 180 / Math.PI);
  }

  private saveCheckpoint() {
    const store = this.store;
    if (!store) return;
    const captureAt = this.lanMetrics && performance.now();
    const { core } = this.rules;
    const { weapon } = this.physics;
    const { players, fighters } = core.participants;
    const state: BattleCheckpoint = {
      battleId: this.battleId, revision: ++this.checkpointRevision, turnNumber: this.turnNumber,
      players, fighters, activePlayerId: core.turn.playerId, wind: core.turn.wind,
      angle: weapon.aim.angle, result: core.result,
      terrain: { revision: this.revision, hash: this.hash, full: true, chunks: Array.from(this.terrain.solidChunks(), encodeChunk) },
      actors: fighters.map(({ id }, slot) => {
        const actor = this.physics.fighterAt(slot);
        const { selected, ammo } = weapon.loadout(actor);
        return { ...actor.position, facing: actor.facing, hp: core.health.hp(id), motion: actor.checkpointMotion(),
          loadout: { selected, ammo: { ...ammo } } };
      }),
    };
    this.measure('checkpointCaptureMs', captureAt);
    const queuedAt = this.lanMetrics && performance.now();
    const record = this.lanMetrics?.add.bind(this.lanMetrics);
    // The promise callback runs after the synchronous physics step.
    this.pendingSave = this.pendingSave.then(async () => {
      if (this.saveFenced) return;
      this.measure('checkpointQueueMs', queuedAt);
      for (let attempt = 1; ; attempt++) {
        try {
          if (await store.save(this.roomId, state, record)) return;
          console.error('Комната больше не владеет боем', this.battleId);
          this.saveFenced = this.shuttingDown = true;
          void this.disconnect();
          return;
        } catch (error) {
          if (attempt === 3) throw error;
          await delay(250 * attempt);
        }
      }
    }).catch((error) => {
      console.error('Не удалось сохранить бой', this.battleId, state.revision, error);
    });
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
      sequence: ++this.snapshotSequence, tick: this.tick, turn: this.turn, pauseMs, activeSlot: core.participants.players.findIndex(({ id }) => id === playerId),
      phase, remaining, wind, result: core.result, canMove: core.canMove, canAim: core.canAim && character.canAim && !weapon.projectiles.teleportInFlight,
      angle: weapon.aim.angle, power: weapon.power, charging: weapon.isCharging, tool: weapon.toolPose, terrainRevision: this.revision, terrainHash: this.hash,
      loadouts: core.participants.fighters.map((_, slot) => weapon.loadout(this.physics.fighterAt(slot))),
      fighters: core.participants.fighters.map(({ id }, slot) => {
        const actor = this.physics.fighterAt(slot);
        return { ...actor.position, ...actor.animationFrame(1, timestep, actor === character),
          visible: actor.visible, canAim: actor.canAim, teleportRevision: actor.teleportRevision, hp: core.health.hp(id) };
      }),
      projectiles: [...weapon.projectiles.poses(1)], cues,
    };
  }

  private measure(name: string, start?: number) {
    if (start !== undefined) this.lanMetrics?.add(name, performance.now() - start);
  }

  private sendSnapshot(cues: PresentationCue[], client?: Client) {
    const buildAt = this.lanMetrics && performance.now();
    const state = this.snapshot(cues);
    this.measure('snapshotBuildMs', buildAt);
    const sendAt = this.lanMetrics && performance.now();
    if (this.lanMetrics && sendAt !== undefined && !client && !this.paused) {
      if (this.lastSnapshotAt !== undefined) this.lanMetrics.add('snapshotSendIntervalMs', sendAt - this.lastSnapshotAt);
      this.lastSnapshotAt = sendAt;
    }
    if (client) client.send('snapshot', state);
    else this.broadcast('snapshot', state);
    this.measure('snapshotSendMs', sendAt);
    if (this.lanMetrics) {
      for (const recipient of client ? [client] : this.clients) {
        const socket = recipient.ref as { bufferedAmount?: number };
        if (socket.bufferedAmount !== undefined) this.lanMetrics.add('wsBufferedBytes', socket.bufferedAmount);
      }
    }
  }

  private publish() {
    this.sendSnapshot(this.cues.splice(0));
    if (this.rules.finished && !this.ended) {
      if (!this.restoredResult) this.saveCheckpoint();
      this.ended = true;
      this.metrics?.stop(this.roomId);
    }
  }

  onBeforeShutdown() {
    this.shuttingDown = true;
    super.onBeforeShutdown();
  }

  async onDispose() {
    this.unsubscribeTerrain?.();
    this.physics?.dispose();
    this.terrain?.dispose();
    this.metrics?.disposed(this.roomId);
    await this.pendingSave;
    this.diagnostics?.remove(this.roomId);
  }
}
