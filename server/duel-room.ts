import { isBattleWeapon, type WeaponLevels } from '../src/weapon-config';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { matchMaker, Room } from '@colyseus/core';
import type { Client } from '@colyseus/core';
import { WebSocketClient } from '@colyseus/ws-transport';
import * as rapier from '@dimforge/rapier2d-compat';
import { mapIds, maps, type MapId } from '../src/maps';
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
  duelAlreadyOpenCloseCode, inputSequenceVersion, inviteExpiredCloseCode, movementInputLifetimeTicks,
  movementPredictionVersion, snapshotIntervalMs, unconfirmedDuelCloseCode, unsupportedWeaponLevelCloseCode,
  weaponAssetsInvalidated, weaponAssetsVersion,
} from '../src/network/protocol';
import type { BattleSnapshot, DuelArsenal, MatchInfo, TerrainRevision, TerrainHash, TerrainUpdate, WeaponAssetOffer } from '../src/network/protocol';

import type { Pool } from 'pg';
import { saveDuelResult } from './db/duel-storage';
import { databaseErrorCode } from './db/database';
import type { BattleFinishReason } from './db/schema/battles';
import {
  inspectDuelBusy, inspectDuelStart, returnDeadline, rememberDisconnect, clearReturn, loadCreatorDuel,
  readDuelArsenal, releaseCreatorRoom, interruptFailedSaves, markFailedSave, queueFailedDuelStart,
  ReturnExpiredError, trackBattleWrite, type DuelStartAttempt,
} from './creator-duel';
import type { DuelProfile, DuelSeat } from './game-control-types';
import { duelConfig as onlineConfig, type DuelResult } from '../src/network/duel-config';

interface RoomOptions {
  pool: Pool;
  inviteId?: string;
  sources: ReadonlyMap<MapId, SolidSource>;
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

interface Seat {
  client: WebSocketClient;
  lastPresence?: number;
  slot: number;
  ready: boolean;
  sceneReady?: boolean;
  visible?: boolean;
  info?: 'loading' | 'sent';
  selectiveAssets?: boolean;
  assetVersion?: number;
  lastSync: number;
  input: InputSession;
}
const presenceTimeoutMs = 8000;
const idle: CharacterCommand = { direction: 0 };
const stepMs = timestep * 1000;
const snapshotSteps = Math.round(snapshotIntervalMs / stepMs);
type PlayedDuelResult = Exclude<DuelResult, { kind: string }>;
type ForfeitReason = 'surrender' | 'reconnect_timeout' | 'both_reconnect_timeout';
type PlayedFinishReason = Exclude<BattleFinishReason, 'legacy_unknown' | 'technical_interruption'>;

export class CreatorRoom extends Room {
  // Only the authenticated HTTP endpoint can issue a seat.
  static async onAuth(): Promise<never> { throw Error('Откройте дуэль из игры.'); }

  maxClients = 2;
  maxMessagesPerSecond = 80;
  private markingStart = false;
  private closing = false;
  private inviteId!: string;
  private mapId!: MapId;
  private pool!: Pool;
  private profiles!: Awaited<ReturnType<typeof loadCreatorDuel>>['profiles'];
  private confirmedResult?: PlayedDuelResult;
  private saving?: Promise<void>;
  private readonly seats = new Map<string, Seat>();
  private readonly reservations = new Map<number, { sessionId: string; ticket?: DuelSeat }>();
  private retiringBeforeStart = 0;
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
  private loadouts?: readonly [WeaponLevels, WeaponLevels];
  private weaponOffer?: WeaponAssetOffer;
  private weaponOfferVersion = 0;

  async onCreate({ sources, polygons, inviteId, pool }: RoomOptions) {
    if (!inviteId || !pool) throw Error('Нет приглашения.');
    this.inviteId = inviteId;
    this.pool = pool;
    await this.setPrivate();
    const duel = await loadCreatorDuel(pool, inviteId);
    // The lobby can address the owning room through Colyseus without creating a seat.
    this.roomId = inviteId;
    this.inviteTimeout = this.clock.setTimeout(() => this.expireInvite(), Math.max(0, duel.expiresAt - Date.now()));
    this.profiles = duel.profiles;

    // Keep the spawn draw deterministic for an invitation on the same map.
    let seed = parseInt(inviteId.slice(0, 8), 16);
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    random(); // Preserve the RNG sequence consumed by resetScenario.
    try {
      const mapId = mapIds.find(id => id === duel.mapId);
      if (!mapId) throw Error('Карта отсутствует в конфигурации.');
      this.mapId = mapId;
      const source = sources.get(this.mapId);
      if (!source) throw Error(`Геометрия грунта карты ${this.mapId} недоступна.`);
      this.terrain = new TerrainState(polygons, source);
      this.hash = terrainHash(this.terrain);
      this.physics = new BattlePhysics(rapier, this.terrain, maps[this.mapId],
        (cue) => {
          if (cue.type === 'rocket-shot' || cue.type === 'shotgun-shot' || cue.type === 'uzi-shot') {
            cue.slot = this.rules.core.participants.players.findIndex(({ id }) => id === this.rules.core.turn.playerId);
          }
          this.cues.push(cue);
        }, (...args) => new CharacterController(...args));
      this.rules = new DuelRules(this.physics, { ...duelConfig, turnSeconds: onlineConfig.liveTurnSeconds }, randomUUID, (event) => {
        if (event.damage) this.cues.push({ type: 'damage' });
        if (event.dead) this.cues.push({ type: 'death' });
      }, (phase) => {
        if (phase === 'TURN_START' && this.rules.core.canControl) this.cues.push({ type: 'turn-start' });
      }, cue => this.cues.push(cue));
      this.physics.resetScenario(2, this.rules, random);
    } catch (error) {
      console.error('Ошибка инициализации карты дуэли', { battle_id: inviteId, map_id: duel.mapId, error });
      throw error;
    }
    this.unsubscribeTerrain = this.terrain.onChange(({ chunks }) => {
      this.revision++;
      this.hash = terrainHash(this.terrain);
      this.broadcast('terrain', { revision: this.revision, hash: this.hash, full: false,
        chunks: chunks.map(encodeChunk) } satisfies TerrainUpdate);
    });
    this.onMessage('info', (client, version) => void this.sendInfo(client, version));
    this.onMessage('presence', (client, visible) => {
      const seat = this.seatFor(client);
      if (!seat || seat.lastPresence === undefined || typeof visible !== 'boolean' || this.rules.finished) return;
      seat.lastPresence = Date.now();
      seat.visible = visible;
      if (!visible) this.markAway(seat);
      else if (this.resumeSeat(seat)) this.syncSeat(seat);
    });
    this.clock.setInterval(() => {
      if (this.closing) return;
      if (!this.started && this.clients.length) void this.tryStart();
      for (const seat of this.seats.values()) {
        if (seat.lastPresence !== undefined && Date.now() - seat.lastPresence >= presenceTimeoutMs) {
          seat.visible = false;
          this.markAway(seat);
        }
      }
    }, 1000);
    this.onMessage('ready', (client, visible) => this.ready(client, visible));
    this.onMessage('weapon-assets-ready', (client, version) => this.confirmWeaponAssets(client, version));
    this.onMessage('terrain-request', (client) => this.sendTerrain(client));
    this.onMessage('input', (client, payload: unknown) => this.receive(client, payload));
    this.setFixedTimestep(() => this.advance(), 60);
  }

  override disconnect(closeCode?: number) {
    this.closing = true;
    return super.disconnect(closeCode);
  }

  private expireInvite() {
    if (this.started || this.closing) return;
    if (this.markingStart) {
      // The INSERT may precede the deadline even if its COMMIT reply follows it.
      this.inviteTimeout = this.clock.setTimeout(() => this.expireInvite(), 1000);
      return;
    }
    void this.disconnect(inviteExpiredCloseCode);
  }

  async reserveParticipant(listing: Awaited<ReturnType<typeof matchMaker.createRoom>>, slot: number, profile: DuelProfile) {
    if (this.closing || this.rules.finished) return;
    const pending = this.reservations.get(slot);
    if (pending && !pending.ticket) return;
    // A lost HTTP response can be retried with the same unconsumed reservation.
    if (pending && this.hasReservedSeat(pending.sessionId)) return pending.ticket;
    const previous = [...this.seats.values()].find(seat => seat.slot === slot);
    if (previous?.client.readyState === 1 && (previous.lastPresence === undefined ||
        (previous.visible && Date.now() - previous.lastPresence < presenceTimeoutMs))) return;

    const sessionId = randomUUID();
    const reservation: { sessionId: string; ticket?: DuelSeat } = { sessionId };
    this.reservations.set(slot, reservation);
    const keepRoom = previous !== undefined && !this.started;
    if (keepRoom) {
      this.retiringBeforeStart++;
      this.autoDispose = false;
    }
    try {
      if (previous) await this.retireSeat(previous);
      if (this.closing || this.rules.finished) {
        this.reservations.delete(slot);
        return;
      }
      const deadline = returnDeadline(this.inviteId, slot);
      if (deadline !== undefined && deadline <= Date.now()) throw new ReturnExpiredError();
      const ticket = await matchMaker.reserveSeatFor(listing, {}, { sessionId, slot, profile });
      if (this.closing) {
        this.reservations.delete(slot);
        return;
      }
      reservation.ticket = ticket;
      return ticket;
    } catch (error) {
      this.reservations.delete(slot);
      throw error;
    } finally {
      if (keepRoom) {
        this.retiringBeforeStart--;
        if (!this.closing && !this.retiringBeforeStart && !this.started && !this.markingStart) this.autoDispose = true;
      }
    }
  }

  private async retireSeat(seat: Seat) {
    const { client } = seat;
    this.removeSeat(client);
    if (client.readyState === 3) return;
    // Keep the two-client capacity. Colyseus frees the transport slot on close.
    await new Promise<void>(resolve => {
      client.ref.once('close', resolve);
      client.ref.terminate();
    });
  }

  onJoin(client: Client) {
    const auth = client.auth as { slot: number; profile: DuelProfile } | undefined;
    if (this.closing || !auth || !(client instanceof WebSocketClient) || this.reservations.get(auth.slot)?.sessionId !== client.sessionId ||
        [...this.seats.values()].some(entry => entry.slot === auth.slot)) {
      client.leave(duelAlreadyOpenCloseCode);
      return;
    }
    const { slot, profile } = auth;
    this.reservations.delete(slot);
    client.reconnectionToken = randomBytes(32).toString('base64url');

    this.seats.set(client.sessionId, { client, slot, ready: false, lastSync: -Infinity, input: inputSession() });
    const previous = this.profiles[slot];
    const appearance = previous.appearance ?? profile.appearance;
    if (previous.name !== profile.name || previous.xp !== profile.xp || previous.avatarUrl !== profile.avatarUrl ||
        previous.appearance !== appearance) {
      this.profiles[slot] = { ...profile, appearance };
      this.broadcast('duel-profiles', this.matchInfo(slot).players, { except: client });
    }
  }

  onDrop(client: Client) { this.removeSeat(client); }

  onLeave(client: Client) { this.removeSeat(client); }

  private seatFor(client: Client) {
    const seat = this.seats.get(client.sessionId);
    return !this.closing && seat?.client === client ? seat : undefined;
  }

  private removeSeat(client: Client) {
    const seat = this.seats.get(client.sessionId);
    if (seat?.client !== client) return;
    this.seats.delete(client.sessionId);
    if (this.closing) return;
    if (!this.started && this.weaponOffer) {
      const { version } = this.weaponOffer;
      this.weaponOffer = undefined;
      for (const remaining of this.seats.values()) {
        remaining.assetVersion = undefined;
        if (remaining.selectiveAssets && remaining.info === 'sent') {
          remaining.client.send(weaponAssetsInvalidated, version);
        }
      }
    }
    this.markAway(seat);
  }

  private markAway(seat: Seat) {
    if (!seat.ready || this.rules.finished) return;
    seat.ready = false;
    if (!this.started) return;
    rememberDisconnect(this.inviteId, seat.slot);
    this.discardMovement();
    if (this.rules.core.participants.players[seat.slot].id === this.rules.core.turn.playerId) {
      if (this.physics.weapon.automaticActive) this.physics.weapon.cancelCharge();
      else this.physics.weapon.cancel();
    }
    this.broadcast('snapshot', this.liveSnapshot([]));
  }

  private async sendInfo(client: Client, version: unknown) {
    const seat = this.seatFor(client);
    if (!seat || seat.info) return;
    seat.info = 'loading';
    seat.selectiveAssets = version === weaponAssetsVersion;
    try {
      const preview = seat.selectiveAssets && !this.started ? await readDuelArsenal(this.pool, this.inviteId) : undefined;
      if (this.seatFor(client) !== seat) return;
      if (seat.selectiveAssets && !this.started && !preview) {
        client.leave(unsupportedWeaponLevelCloseCode);
        return;
      }
      const info = this.matchInfo(seat.slot);
      if (seat.selectiveAssets) {
        info.weaponAssetsVersion = weaponAssetsVersion;
        if (this.started) info.weaponOffer = this.weaponOffer;
        if (!info.weaponOffer) info.weaponPreview = preview;
      }
      client.send('info', info);
      seat.info = 'sent';
      void this.tryStart();
    } catch (error) {
      console.error('Ошибка подготовки арсенала дуэли', error);
      if (this.seatFor(client) === seat) client.leave();
    }
  }

  private matchInfo(slot: number): MatchInfo {
    const { players, fighters } = this.rules.core.participants;
    return { mapId: this.mapId, slot, players: players.map((player, index) => ({ ...player, ...this.profiles[index] })),
      fighters, fighterMaxHp: fighters.map(({ id }) => this.rules.core.health.maxHp(id)) };
  }

  private sendTerrain(client: Client) {
    const seat = this.seatFor(client);
    const now = performance.now();
    if (!seat || now - seat.lastSync < 1000) return;
    seat.lastSync = now;
    client.send('terrain', { revision: this.revision, hash: this.hash, full: true,
      chunks: Array.from(this.terrain.solidChunks(), encodeChunk) } satisfies TerrainUpdate);
  }

  private assetsReady(seat: Seat) {
    return !seat.selectiveAssets || (this.weaponOffer !== undefined && seat.assetVersion === this.weaponOffer.version);
  }

  private resumeSeat(seat: Seat) {
    if (seat.ready || !seat.sceneReady || !seat.visible || (this.started && !this.assetsReady(seat))) return false;
    const deadline = returnDeadline(this.inviteId, seat.slot);
    if (deadline !== undefined && Date.now() >= deadline) { seat.client.leave(); return false; }
    clearReturn(this.inviteId, seat.slot);
    seat.ready = true;
    if (!this.started) void this.tryStart();
    return true;
  }

  private syncSeat(seat: Seat) {
    this.sendTerrain(seat.client);
    if (!this.rules.finished || this.confirmedResult) seat.client.send('snapshot', this.liveSnapshot([]));
  }

  private ready(client: Client, visible: unknown) {
    const seat = this.seatFor(client);
    if (!seat || seat.info !== 'sent') return;
    const deadline = returnDeadline(this.inviteId, seat.slot);
    if (deadline !== undefined && Date.now() >= deadline) { client.leave(); return; }
    seat.sceneReady = true;
    seat.visible = visible !== false;
    seat.lastPresence = Date.now();
    this.resumeSeat(seat);
    this.syncSeat(seat);
  }

  private confirmWeaponAssets(client: Client, version: unknown) {
    const seat = this.seatFor(client);
    if (!seat?.sceneReady || !seat.selectiveAssets || seat.client.readyState !== 1 || !this.weaponOffer ||
        version !== this.weaponOffer.version || seat.assetVersion === version) return;
    seat.assetVersion = this.weaponOffer.version;
    if (this.started) {
      if (this.resumeSeat(seat)) this.syncSeat(seat);
    } else {
      void this.tryStart();
    }
  }

  private sameArsenal(arsenal: DuelArsenal) {
    // The database query orders weapon keys so equivalent loadouts serialize identically.
    return this.weaponOffer &&
      JSON.stringify(this.weaponOffer.loadouts) === JSON.stringify(arsenal.loadouts) &&
      JSON.stringify(this.weaponOffer.teleportStock) === JSON.stringify(arsenal.teleportStock);
  }

  private offerArsenal(arsenal: DuelArsenal) {
    if (this.sameArsenal(arsenal)) return;
    this.weaponOffer = { ...arsenal, version: ++this.weaponOfferVersion };
    for (const seat of this.seats.values()) {
      if (seat.selectiveAssets && seat.info === 'sent') seat.client.send('weapon-assets', this.weaponOffer);
    }
  }

  private sendBusyStatus(busy?: readonly (string | null | undefined)[]) {
    for (const seat of this.seats.values()) {
      if (seat.info !== 'sent') continue;
      seat.client.send('duel-busy', { current: busy?.[seat.slot] ?? null, opponent: !!busy?.[1 - seat.slot] });
    }
  }

  private tryStart() {
    if (this.closing || this.started || this.markingStart || !this.seats.size) return;
    return trackBattleWrite(this.prepareStart());
  }

  private async prepareStart() {
    const pair = [...this.seats.values()];
    const current = () => pair.length === 2 && pair.every(seat =>
      this.seatFor(seat.client) === seat && seat.client.readyState === 1 && seat.info === 'sent');
    const selective = pair.some(seat => seat.selectiveAssets);
    const bothReady = () => current() && pair.every(seat => seat.ready && this.assetsReady(seat));
    this.markingStart = true;
    let attempt: DuelStartAttempt | undefined;
    let failureCode: string | undefined;
    try {
      if (!current() || ((this.weaponOffer || !selective) && !bothReady())) {
        const status = await inspectDuelBusy(this.pool, this.inviteId);
        if (this.closing) return;
        if (status.expired) await this.disconnect(inviteExpiredCloseCode);
        else this.sendBusyStatus(status.busy);
        return;
      }
      this.autoDispose = false;
      attempt = { id: randomUUID(), phase: 'before_commit' };
      const status = await inspectDuelStart(this.pool, this.inviteId, attempt, current,
        arsenal => bothReady() && (!selective || this.sameArsenal(arsenal) === true));
      if (this.closing) return;
      if (status.expired) { await this.disconnect(inviteExpiredCloseCode); return; }
      if (status.unsupportedWeapons) { await this.disconnect(unsupportedWeaponLevelCloseCode); return; }
      this.sendBusyStatus(status.busy);
      const { arsenal, fighterMaxHp } = status;
      if (!arsenal) return;
      if (!fighterMaxHp) {
        if (selective && current()) this.offerArsenal(arsenal);
        return;
      }
      this.offerArsenal(arsenal);
      const { loadouts, teleportStock } = arsenal;
      const { players } = this.rules.core.participants;
      this.rules.core.initializeHealth(players.map(({ name }, slot) => ({ name, maxHp: fighterMaxHp[slot] })));
      this.loadouts = loadouts;
      this.physics.setLoadouts(loadouts, teleportStock);
      this.broadcast('duel-health', fighterMaxHp);
      this.inviteTimeout?.clear();

      // A client can leave while PostgreSQL is committing the start.
      for (const slot of [0, 1]) {
        const seat = [...this.seats.values()].find(entry => entry.slot === slot);
        if (!seat?.ready || !this.assetsReady(seat) || seat.client.readyState !== 1) {
          if (seat) seat.ready = false;
          rememberDisconnect(this.inviteId, slot);
        }
      }
      this.publish();
      if (!this.closing) this.started = true;
    } catch (error) {
      failureCode = databaseErrorCode(error);
      if (!this.closing) void this.disconnect();
    } finally {
      this.markingStart = false;
      if (!this.closing && !this.started && !this.retiringBeforeStart) this.autoDispose = true;

      // The async start owns this context even if onDispose already ran.
      // inspectDuelStart releases its connection before returning or throwing.
      if (attempt && this.closing && !this.started && (failureCode || attempt.phase !== 'before_commit')) {
        console.error('Старт дуэли прекращён', {
          battle_id: this.inviteId, start_attempt_id: attempt.id,
          stage: attempt.phase === 'committed' ? 'room_setup' : attempt.phase, code: failureCode ?? 'ROOM_CLOSED',
        });
        if (attempt.phase !== 'before_commit') queueFailedDuelStart(this.pool, this.inviteId, attempt.id);
      }
    }
  }

  private receive(client: Client, payload: unknown) {
    if (!payload || typeof payload !== 'object') return;
    const seat = this.seatFor(client);
    if (!seat) return;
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
      case 'equip':
        if (isBattleWeapon(command.weapon)) this.physics.equipWeapon(command.weapon);
        break;
      case 'aim':
      case 'release':
      case 'fire': {
        if (command.type === 'fire' && (weapon.selected.projectile.mode !== 'hitscan' || weapon.automaticActive || !character.canAim)) return;
        const { angle } = command;
        if (typeof angle !== 'number' || !(Math.abs(angle) <= Math.PI) || !dispatch({ type: 'AIM', angle })) return;
        weapon.aim.setAngle(angle);
        if (command.type === 'release') weapon.release();
        if (command.type === 'fire') weapon.fire(character);
        break;
      }
      case 'charge':
        if (dispatch({ type: 'CHARGE' })) weapon.hold(character);
        break;
      case 'cancel':
        if (core.canControl) weapon.cancelCharge();
        break;
    }
  }

  private receiveSurrender(seat: Seat) {
    return seat.ready && this.rules.core.turn.phase !== 'BATTLE_START' && this.surrenderSlot(seat.slot);
  }

  async surrenderFromLobby(slot: number) {
    // The authenticated player can be away. Never replace a result being saved.
    if (!this.saving) this.surrenderSlot(slot);
    await this.saving;
  }

  private surrenderSlot(slot: number) {
    const { core } = this.rules;
    if (this.closing || !this.started || this.rules.finished) return false;

    const now = Date.now();
    const opponentDeadline = returnDeadline(this.inviteId, 1 - slot);
    if (opponentDeadline !== undefined && opponentDeadline <= now) {
      // The disconnect wins this race. Let the current turn resolve under the usual pause rules.
      this.waitForOnlinePlayers(now);
      return true;
    }

    if (!this.rules.surrender(core.participants.players[slot].id)) return false;
    this.tick++;
    this.finishBattle('surrender');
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
    if (this.closing || !this.started || this.rules.finished || this.waitForOnlinePlayers()) return;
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
    this.finishBattle(expired.length === 2 ? 'both_reconnect_timeout' : 'reconnect_timeout');
    return true;
  }

  private finishBattle(forfeit?: ForfeitReason) {
    const { result, participants } = this.rules.core;
    if (!result) return;
    this.discardMovement();
    const winnerSlot = 'winnerId' in result ? participants.players.findIndex(player => player.id === result.winnerId) : null;
    const payout = onlineConfig.rewards;
    // A double reconnect timeout also ends in a draw, but earns no reward.
    const rewards = winnerSlot === null
      ? (forfeit ? undefined : participants.players.map(() => payout.draw))
      : participants.players.map((_, slot) => {
          if (slot === winnerSlot) return payout.winner;
          return forfeit ? payout.surrender : payout.loser;
        });
    const reason = forfeit ?? (winnerSlot === null ? 'draw' : 'victory');
    this.saving = trackBattleWrite(this.saveBattleResult({ winnerSlot, rewards }, reason));
  }

  private async saveBattleResult(summary: PlayedDuelResult, reason: PlayedFinishReason, attempt: 1 | 2 = 1): Promise<void> {
    let confirmed: boolean;
    try {
      confirmed = await saveDuelResult(this.pool, this.inviteId, reason, summary) === 'confirmed';
    } catch (error) {
      console.error('Ошибка сохранения результата дуэли', {
        battle_id: this.inviteId, attempt, code: databaseErrorCode(error),
      });
      if (attempt === 1) {
        await delay(3000);
        return this.saveBattleResult(summary, reason, 2);
      }
      markFailedSave(this.inviteId);
      void interruptFailedSaves(this.pool);
      await this.disconnect(unconfirmedDuelCloseCode);
      return;
    }
    if (confirmed) {
      this.confirmedResult = summary;
      this.publish();
    }
    await this.disconnect();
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
      phase, remaining, wind, loadouts: this.loadouts, activeWeapon: weapon.selected.id,
      teleportStock: [this.physics.teleportRemainingAt(0), this.physics.teleportRemainingAt(1)],
      weaponLocked: this.physics.weaponLocked,
      equipLocked: core.turn.equipLocked,
      automaticSecondsRemaining: weapon.automaticSecondsRemaining,
      shotgunShotsRemaining: weapon.selected.projectile.mode === 'hitscan' && !weapon.selected.projectile.automatic
        ? core.turn.shotsAvailable(weapon.selected.projectile.shotsPerTurn) : undefined,
      selectedWeapons: [this.physics.selectedWeaponAt(0), this.physics.selectedWeaponAt(1)],
      aimAngles: [this.physics.aimAngleAt(0), this.physics.aimAngleAt(1)],
      bazookaLevels: this.loadouts && [this.loadouts[0].bazooka ?? 1, this.loadouts[1].bazooka ?? 1], result: core.result, rewards: this.confirmedResult?.rewards,
      canMove: core.canMove, canAim: this.rules.canAct && (character.canAim || weapon.automaticActive),
      angle: weapon.aim.angle, firingAngle: weapon.automaticActive ? weapon.firingAngle : undefined,
      power: weapon.power, chargeDuration: weapon.chargeDuration, terrainRevision: this.revision, terrainHash: this.hash,
      fighters: core.participants.fighters.map(({ id }, slot) => {
        const actor = this.physics.fighterAt(slot);
        return { ...actor.position, ...actor.animationFrame(1, timestep, actor === character),
          visible: actor.visible, canAim: actor.canAim, teleportSequence: actor.teleportSequence, hp: core.health.hp(id) };
      }),
      projectiles: [...weapon.projectiles.poses(1)], cues,
    };
  }

  private publish() {
    this.broadcast('snapshot', this.liveSnapshot(this.cues.splice(0)));
  }

  onDispose() {
    this.closing = true;
    releaseCreatorRoom(this.inviteId);
    this.unsubscribeTerrain?.();
    this.physics?.dispose();
    this.terrain?.dispose();
  }
}
