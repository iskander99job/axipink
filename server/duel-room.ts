import { randomUUID } from 'node:crypto';
import { Room } from '@colyseus/core';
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
import { snapshotIntervalMs } from '../src/network/protocol';
import type { BattleSnapshot, MatchInfo, TerrainRevision, TerrainHash, TerrainUpdate } from '../src/network/protocol';

interface RoomOptions { source: SolidSource; polygons: TerrainPolygons }
interface Seat { slot: number; ready: boolean; lastSync: number }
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
  private turn = 0;
  private revision: TerrainRevision = 0;
  private hash: TerrainHash = '';
  private input = idle;
  private inputExpires = 0;
  private unsubscribeTerrain?: () => void;

  onCreate({ source, polygons }: RoomOptions) {
    this.terrain = new TerrainState(polygons, source);
    this.hash = terrainHash(this.terrain);
    this.physics = new BattlePhysics(rapier, this.terrain, map.worldWidth, map.worldHeight,
      (cue) => this.cues.push(cue), (...args) => new CharacterController(...args));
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
    this.onMessage('terrain-request', (client) => this.sendTerrain(client));
    this.onMessage('input', (client, payload: unknown) => this.receive(client, payload));
    this.setFixedTimestep(() => this.advance(), 60);
  }

  onJoin(client: Client) {
    const slot = Array.from(this.seats.values()).some((seat) => seat.slot === 0) ? 1 : 0;
    this.seats.set(client.sessionId, { slot, ready: false, lastSync: -Infinity });
  }

  onLeave(client: Client) {
    this.seats.delete(client.sessionId);
    if (!this.started || this.ended) return;
    this.ended = true;
    this.input = idle;
    this.physics.weapon.cancel();
    this.physics.weapon.projectiles.clear();
    this.broadcast('interrupted', true);
  }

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
    client.send('terrain', { revision: this.revision, hash: this.hash, full: true,
      chunks: Array.from(this.terrain.solidChunks(), encodeChunk) } satisfies TerrainUpdate);
  }

  private ready(client: Client) {
    const seat = this.seats.get(client.sessionId);
    if (!seat || this.started) return;
    seat.ready = true;
    if (this.seats.size !== 2 || [...this.seats.values()].some((entry) => !entry.ready)) return;
    this.started = true;
    void this.lock();
    this.physics.resetScenario(2, this.rules);
    this.physics.weapon.aim.setDegrees(12);
    this.publish();
  }

  private receive(client: Client, payload: unknown) {
    if (!this.started || this.ended || !payload || typeof payload !== 'object') return;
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
    this.tick++;
    const previous = this.rules.core.turn.playerId;
    this.physics.fixedStep(() => {
      const input = this.tick <= this.inputExpires ? this.input : idle;
      this.input = { direction: input.direction };
      return input;
    });
    if (previous !== this.rules.core.turn.playerId) {
      this.input = idle;
      this.turn++;
    }
    if (this.tick % snapshotSteps === 0 || this.rules.finished) this.publish();
  }

  private publish() {
    const { core } = this.rules;
    const { playerId, phase, remaining, wind } = core.turn;
    const { weapon, character } = this.physics;
    this.broadcast('snapshot', {
      tick: this.tick, turn: this.turn, activeSlot: core.participants.players.findIndex(({ id }) => id === playerId),
      phase, remaining, wind, result: core.result, canMove: core.canMove, canAim: core.canControl && character.canAim,
      angle: weapon.aim.angle, power: weapon.power, terrainRevision: this.revision, terrainHash: this.hash,
      fighters: core.participants.fighters.map(({ id }, slot) => {
        const actor = this.physics.fighterAt(slot);
        return { ...actor.position, ...actor.animationFrame(1, timestep, actor === character),
          visible: actor.visible, canAim: actor.canAim, hp: core.health.hp(id) };
      }),
      projectiles: [...weapon.projectiles.poses(1)], cues: this.cues.splice(0),
    } satisfies BattleSnapshot);
    if (core.result) this.ended = true;
  }

  onDispose() {
    this.unsubscribeTerrain?.();
    this.physics?.dispose();
    this.terrain?.dispose();
  }
}
