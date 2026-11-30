import { TimedTerrain } from './load/server-metrics';
import type { ServerMetrics } from './load/server-metrics';
import { randomBytes, randomUUID } from 'node:crypto';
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
import { encodeChunk, terrainHash } from '../src/network/terrain-sync';
import {
  guestAlreadyJoinedCode, guestIdPattern, inviteExpiredCloseCode, inviteLifetimeMs, privateDuelRoom,
  reconnectSeconds, snapshotIntervalMs,
} from '../src/network/protocol';
import type { BattleSnapshot, MatchInfo, TerrainRevision, TerrainHash, TerrainUpdate } from '../src/network/protocol';

interface GuestOptions { guestId?: unknown }
interface RoomOptions extends GuestOptions { source: SolidSource; polygons: TerrainPolygons; metrics?: ServerMetrics }
interface Seat { slot: number; ready: boolean; lastSync: number; deadline?: number; expired?: boolean }
const idle: CharacterCommand = { direction: 0 };
const stepMs = timestep * 1000;
const snapshotSteps = Math.round(snapshotIntervalMs / stepMs);

function validateGuestId(guestId: unknown) {
  if (typeof guestId !== 'string' || !guestIdPattern.test(guestId)) {
    throw new ServerError(ErrorCode.AUTH_FAILED, 'Invalid guest identity.');
  }
  return guestId;
}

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
  private inviteTimeout?: ReturnType<Room['clock']['setTimeout']>;
  private hostGuestId?: string;

  private metrics?: ServerMetrics;
  onUncaughtException?: Room['onUncaughtException'];

  async onCreate({ source, polygons, metrics, guestId }: RoomOptions) {
    if (this.roomName === privateDuelRoom) {
      this.hostGuestId = validateGuestId(guestId);
      this.roomId = `invite-${randomBytes(16).toString('hex')}`;
      await this.setPrivate();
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
    });
    this.unsubscribeTerrain = this.terrain.onChange(({ chunks }) => {
      this.revision++;
      this.hash = terrainHash(this.terrain);
      this.broadcast('terrain', { revision: this.revision, hash: this.hash, full: false,
        chunks: chunks.map(encodeChunk) } satisfies TerrainUpdate);
    });
    this.onMessage('info', (client) => this.sendInfo(client));
    this.onMessage('ready', (client) => this.ready(client));
    this.onMessage('restored', (client, state) => this.restored(client, state));
    this.onMessage('terrain-request', (client) => this.sendTerrain(client));
    this.onMessage('surrender', (client) => this.surrender(client));
    this.onMessage('input', (client, payload: unknown) => this.receive(client, payload));
    this.setFixedTimestep(() => this.advance(), 60);
    if (this.roomName === privateDuelRoom) {
      this.inviteTimeout = this.clock.setTimeout(() => void this.disconnect(inviteExpiredCloseCode), inviteLifetimeMs);
    }
  }

  onJoin(client: Client, options: GuestOptions) {
    const seats = Array.from(this.seats.values());
    let slot = seats.some((seat) => seat.slot === 0) ? 1 : 0;
    if (this.hostGuestId !== undefined) {
      const guestId = validateGuestId(options?.guestId);
      slot = guestId === this.hostGuestId ? 0 : 1;
      if (seats.some((seat) => seat.slot === slot)) {
        throw new ServerError(guestAlreadyJoinedCode, 'The private duel seat is already in use.');
      }
    }
    client.reconnectionToken = randomBytes(32).toString('base64url');
    this.seats.set(client.sessionId, { slot, ready: false, lastSync: -Infinity });
  }

  override checkReconnectionToken(token: string) {
    if (this.hostGuestId !== undefined && !this.ended) {
      // Colyseus reserves the seat in onDrop as it replaces this live connection.
      this.clients.find((client) => client.reconnectionToken === token)?.send('session-transferred');
    }
    return super.checkReconnectionToken(token);
  }

  onDrop(client: Client) {
    const seat = this.seats.get(client.sessionId);
    if (this.ended || !seat || seat.expired) return;
    if (!this.started) {
      if (this.hostGuestId !== undefined) {
        seat.ready = false;
        // The invite timer already bounds how long the host can return before the battle.
        void this.allowReconnection(client, seat.slot === 0 ? 'manual' : reconnectSeconds).catch(() => {});
      }
      return;
    }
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
    client.send('info', {
      slot: seat.slot, started: this.started, players, fighters, maxHp: duelConfig.maxHp,
    } satisfies MatchInfo);
  }

  private sendTerrain(client: Client) {
    const seat = this.seats.get(client.sessionId);
    const now = performance.now();
    if (!seat || now - seat.lastSync < 1000) return;
    seat.lastSync = now;
    client.send('terrain', { revision: this.revision, hash: this.hash, full: true,
      chunks: Array.from(this.terrain.solidChunks(), encodeChunk) } satisfies TerrainUpdate);
  }

  private ready(client: Client) {
    const seat = this.seats.get(client.sessionId);
    if (!seat) return;
    if (this.started) {
      this.sendTerrain(client);
      client.send('snapshot', this.snapshot([]));
      return;
    }
    seat.ready = true;
    if (this.seats.size !== 2 || [...this.seats.values()].some((entry) => !entry.ready)) return;
    this.started = true;
    this.inviteTimeout?.clear();
    this.metrics?.start(this.roomId);
    void this.lock();
    this.physics.resetScenario(2, this.rules);
    this.physics.weapon.aim.setDegrees(12);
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
      client.send('snapshot', this.snapshot([]));
      return;
    }
    seat.ready = true;
    seat.deadline = undefined;
    if (!this.paused) this.metrics?.start(this.roomId);
    this.resolveAbsences();
    if (!this.ended) this.publish();
  }

  private surrender(client: Client) {
    if (!this.started || this.ended) return false;
    const seat = this.seats.get(client.sessionId);
    if (!seat || seat.expired || (seat.deadline !== undefined && performance.now() >= seat.deadline)) return false;
    const player = this.rules.core.participants.players[seat.slot];
    if (!this.rules.surrender(player.id)) return false;
    this.publish();
    // Let Colyseus send the request reply after the final snapshot and before closing the sockets.
    this.clock.setTimeout(() => void this.disconnect(), 0);
    return true;
  }

  private receive(client: Client, payload: unknown) {
    if (!this.started || this.ended || this.paused || !payload || typeof payload !== 'object') return;
    const seat = this.seats.get(client.sessionId);
    if (!seat?.ready || seat.expired) return;
    const command = payload as Record<string, unknown>;
    const { core } = this.rules;
    const fighter = core.participants.fighters[seat.slot];
    if (command.characterId !== fighter.id) return;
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

  private advance() {
    if (!this.started || this.ended) return;
    if (this.paused) {
      this.resolveAbsences();
      return;
    }
    this.tick++;
    const previous = this.rules.core.turn.playerId;
    const start = this.metrics && performance.now();
    this.physics.fixedStep(() => {
      const input = this.tick <= this.inputExpires ? this.input : idle;
      this.input = { direction: input.direction };
      return input;
    });
    if (start !== undefined) this.metrics?.step(performance.now() - start);
    if (previous !== this.rules.core.turn.playerId) {
      this.input = idle;
      this.turn++;
      this.metrics?.turn();
    }
    if (this.tick % snapshotSteps === 0 || this.rules.finished) this.publish();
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

  private publish() {
    this.broadcast('snapshot', this.snapshot(this.cues.splice(0)));
    if (this.rules.finished) {
      this.ended = true;
      this.metrics?.stop(this.roomId);
    }
  }

  onDispose() {
    this.unsubscribeTerrain?.();
    this.physics?.dispose();
    this.terrain?.dispose();
    this.metrics?.disposed(this.roomId);
  }
}
