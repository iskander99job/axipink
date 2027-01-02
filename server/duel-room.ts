import { isBattleWeapon } from '../shared/game/weapons/weapon-inventory';
import type { WeaponLevels } from '../shared/game/weapons/weapon-types';
import { randomBytes, randomUUID } from 'node:crypto';
import { CloseCode, Deferred, matchMaker, Room } from '@colyseus/core';
import type { Client } from '@colyseus/core';
import { WebSocketClient } from '@colyseus/ws-transport';
import * as rapier from '@dimforge/rapier2d-compat';
import { mapIds, maps, type MapId } from '../shared/game/maps/maps';
import { supportedArsenal } from '../shared/game/weapons/weapon-catalog';
import { timestep } from '../shared/game/physics/physics-units';
import { BattlePhysics } from '../shared/game/physics/battle-physics';
import { duelConfig } from '../shared/game/battle/battle-config';
import { CharacterController } from '../shared/game/character/character-controller';
import type { CharacterCommand } from '../shared/game/character/character-controller';
import { DuelRules } from '../shared/game/battle/duel-rules';
import type { PresentationCue } from '../shared/game/battle/presentation-cue';
import { TerrainState } from '../shared/game/terrain/terrain-state';
import type { SolidSource } from '../shared/game/terrain/terrain-state';
import type { TerrainPolygons } from '../shared/game/terrain/terrain-polygons';
import { encodeChunk, terrainHash } from '../shared/game/terrain/terrain-sync';
import {
  duelAlreadyOpenCloseCode, inputSequenceVersion, inviteExpiredCloseCode, movementInputLifetimeTicks,
  movementPredictionVersion, snapshotIntervalMs, unconfirmedDuelCloseCode, unsupportedWeaponLevelCloseCode,
  unsavedDuelCloseCode, duelStartUnavailableCloseCode,
  weaponAssetsInvalidated, weaponAssetsVersion,
} from '../shared/game/network/protocol';
import type { TerrainRevision, TerrainHash, TerrainUpdate } from '../shared/game/network/terrain-update';
import type { BattleSnapshot, MatchInfo, WeaponAssetOffer } from '../shared/game/network/protocol';
import type { DuelArsenal } from '../shared/game/network/duel-arsenal';
import type { DuelProfile } from '../shared/game/network/duel-profile';

import { restoreRoomListings, type DuelListing } from './creator-duel';
import { InternalRequestError } from '../shared/backend/internal-http';
import type { DuelDataClient } from './duel-data-client';
import type { DuelSeat } from '../shared/api/duel-seat';
import type { AttemptState, BattleAttempt, FinishRequest, PlayedDuelResult, RoomData, SeatResult } from '../shared/backend/game-control-types';
import { duelConfig as onlineConfig, interruptedDuel } from '../shared/game/network/duel-config';

interface RoomOptions {
  data: DuelDataClient;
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
  reconnection?: Deferred<Client>;
  lastPresence?: number;
  slot: number;
  ready: boolean;
  sceneReady?: boolean;
  visible?: boolean;
  info?: 'loading' | 'sent';
  currentBattle?: string;
  selectiveAssets?: boolean;
  assetVersion?: number;
  lastSync: number;
  input: InputSession;
}
const presenceTimeoutMs = 8000;
const idle: CharacterCommand = { direction: 0 };
const stepMs = timestep * 1000;
const snapshotSteps = Math.round(snapshotIntervalMs / stepMs);
type ForfeitReason = 'surrender' | 'reconnect_timeout' | 'both_reconnect_timeout';

export class CreatorRoom extends Room {
  // Only the authenticated HTTP endpoint can issue a seat.
  static async onAuth(): Promise<never> { throw Error('Откройте дуэль из игры.'); }

  maxClients = 2;
  maxMessagesPerSecond = 80;
  private markingStart = false;
  private startRequested = false;
  private closing = false;
  private interrupting = false;
  private mapId!: MapId;
  private data!: DuelDataClient;
  private profiles!: RoomData['profiles'];
  private pendingStart?: { attemptId: string; ready: () => boolean; canceling: boolean; settled: Deferred<void> };
  private startAttempt?: BattleAttempt;
  private readinessRevision = 0;
  private confirmedResult?: PlayedDuelResult;
  private saving?: Promise<void>;
  private readonly seats = new Map<string, Seat>();
  private readonly returnDeadlines: [number?, number?] = [];
  private readonly reservations = new Map<number, { sessionId: string; ticket?: DuelSeat }>();
  private retiringBeforeStart = 0;
  private readonly cues: PresentationCue[] = [];
  private terrain!: TerrainState;
  private physics!: BattlePhysics;
  private rules!: DuelRules;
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

  async onCreate({ sources, polygons, inviteId, data }: RoomOptions) {
    if (matchMaker.state === matchMaker.MatchMakerState.SHUTTING_DOWN) throw Error('Сервер останавливается.');
    if (!inviteId) throw Error('Нет приглашения.');
    this.data = data;
    await this.setPrivate();
    const duel = await data.open(inviteId);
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
          if (cue.type === 'rocket-shot' || cue.type === 'shotgun-shot' || cue.type === 'automatic-shot') {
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
    this.onMessage('info', (client, version) => this.requestInfo(client, version));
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

  private get started() { return this.startAttempt !== undefined; }

  private resumeAutoDispose() {
    // Re-enabling autoDispose schedules a timer. Keep it off across an immediate retry.
    if (!this.closing && !this.retiringBeforeStart && !this.started && !this.markingStart) this.autoDispose = true;
  }

  restoreListing() {
    return restoreRoomListings();
  }

  attemptState(attemptId: string, processId: string): AttemptState {
    if (processId !== matchMaker.processId) return 'unknown';
    const pending = this.pendingStart;
    if (pending?.attemptId === attemptId) {
      if (pending.canceling) return 'canceling';
      return pending.ready() ? 'ready' : 'live';
    }
    if (this.startAttempt?.attemptId !== attemptId) return 'missing';
    if (this.interrupting) return 'interrupting';
    return this.saving && !this.closing ? 'finishing' : 'live';
  }

  canReturn(slot: number) {
    return !this.closing && !this.rules.finished && (this.returnDeadlines[slot] ?? 0) > Date.now();
  }

  private returnExpired(slot: number, now = Date.now()) {
    return (this.returnDeadlines[slot] ?? Infinity) <= now;
  }

  override onBeforeShutdown() {
    // Colyseus waits for active rooms to disconnect themselves after saving.
    if (!this.started) void this.disconnect(duelStartUnavailableCloseCode);
  }

  override async disconnect(closeCode?: number) {
    // An in-flight result owns the final disconnect, including at the drain deadline.
    if (closeCode === CloseCode.SERVER_SHUTDOWN && this.saving) return this.saving;
    this.closing = true;
    if (closeCode === CloseCode.SERVER_SHUTDOWN && this.startAttempt) {
      // Keep RPC alive until Fastify has verified this exact interruption.
      this.interrupting = true;
      try {
        const { result } = await this.data.finish({ ...this.startAttempt, reason: interruptedDuel, winnerSlot: null });
        if (result.kind !== interruptedDuel) throw Error('Прерывание не подтверждено.');
      } catch {
        // If the API is down, reconciliation will close the abandoned row.
        closeCode = unconfirmedDuelCloseCode;
        console.error('Нет подтверждения прерывания дуэли.', { battle_id: this.roomId });
      }
    }
    // Keep the room reachable by RPC until registration or cancellation settles.
    if (this.pendingStart) await this.pendingStart.settled.promise;
    return super.disconnect(closeCode);
  }

  private expireInvite() {
    if (this.started || this.closing) return;
    if (this.markingStart) {
      // A start may be recorded before expiry even if the response arrives later.
      this.inviteTimeout = this.clock.setTimeout(() => this.expireInvite(), 1000);
      return;
    }
    void this.disconnect(inviteExpiredCloseCode);
  }

  async reserveParticipant(listing: DuelListing, slot: number, profile: DuelProfile): Promise<SeatResult> {
    if (listing.roomId !== this.roomId || listing.processId !== matchMaker.processId) return { error: 'room_missing' };
    if (!this.started && matchMaker.state === matchMaker.MatchMakerState.SHUTTING_DOWN) return { error: 'room_missing' };
    if (this.returnExpired(slot)) return { error: 'return_expired' };
    if (this.closing || this.rules.finished) return { error: 'duel_already_open' };
    const pending = this.reservations.get(slot);
    if (pending && !pending.ticket) return { error: 'duel_already_open' };
    // A lost HTTP response can be retried with the same unconsumed reservation.
    if (pending?.ticket && this.hasReservedSeat(pending.sessionId)) return { seat: pending.ticket };
    const previous = [...this.seats.values()].find(seat => seat.slot === slot);
    if (previous?.client.readyState === 1 && (previous.lastPresence === undefined ||
        (previous.visible && Date.now() - previous.lastPresence < presenceTimeoutMs))) return { error: 'duel_already_open' };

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
      if (this.closing || this.rules.finished) return { error: 'duel_already_open' };
      if (this.returnExpired(slot)) return { error: 'return_expired' };
      const ticket = await matchMaker.reserveSeatFor(listing, {}, { sessionId, slot, profile });
      if (this.closing || this.rules.finished) return { error: 'duel_already_open' };
      if (this.returnExpired(slot)) return { error: 'return_expired' };
      reservation.ticket = ticket;
      return { seat: ticket };
    } finally {
      if (!reservation.ticket) this.reservations.delete(slot);
      if (keepRoom) {
        this.retiringBeforeStart--;
        this.resumeAutoDispose();
      }
    }
  }

  private async retireSeat(seat: Seat) {
    const { client, reconnection } = seat;
    this.removeSeat(client);
    if (reconnection) {
      // An authenticated return takes over a dropped seat. Let Colyseus release
      // the old token and reservation before asking for a new seat.
      reconnection.reject();
      await reconnection.catch(() => undefined);
      return;
    }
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

  onDrop(client: Client) {
    const seat = this.seatFor(client);
    if (!seat || !this.started || this.rules.finished || !seat.sceneReady) return;
    this.markAway(seat);
    // Going into the background may already have started the return window.
    const remaining = (this.returnDeadlines[seat.slot] ?? 0) - Date.now();
    if (remaining <= 0) return;
    seat.lastPresence = undefined;
    seat.visible = false;
    seat.reconnection = this.allowReconnection(client, remaining / 1000);
  }

  onReconnect(client: Client) {
    const seat = this.seats.get(client.sessionId);
    if (!seat?.reconnection || !(client instanceof WebSocketClient) || this.reservations.has(seat.slot) ||
        !this.canReturn(seat.slot)) {
      if (seat?.reconnection) this.removeSeat(seat.client);
      throw Error('Возврат в поединок недоступен.');
    }
    client.reconnectionToken = randomBytes(32).toString('base64url');
    seat.client = client;
    seat.reconnection = undefined;
    seat.input = inputSession();
    seat.lastSync = -Infinity;
    // Wait for ready after JOIN_ROOM before resuming the participant.
    seat.sceneReady = false;
    client.send('duel-profiles', this.matchInfo(seat.slot).players);
  }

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
    if (!this.started) {
      this.readinessRevision++;
      return;
    }
    this.returnDeadlines[seat.slot] ??= Date.now() + onlineConfig.reconnectSeconds * 1000;
    this.discardMovement();
    if (this.rules.core.participants.players[seat.slot].id === this.rules.core.turn.playerId) {
      if (this.physics.weapon.automaticActive) this.physics.weapon.cancelCharge();
      else this.physics.weapon.cancel();
    }
    this.broadcast('snapshot', this.liveSnapshot([]));
  }

  private requestInfo(client: Client, version: unknown) {
    const seat = this.seatFor(client);
    if (!seat || seat.info) return;
    seat.info = 'loading';
    seat.selectiveAssets = version === weaponAssetsVersion;
    if (this.started) this.sendInfo(seat);
    else void this.tryStart();
  }

  private sendInfo(seat: Seat, preview?: DuelArsenal) {
    const info = this.matchInfo(seat.slot);
    if (seat.selectiveAssets) {
      info.weaponAssetsVersion = weaponAssetsVersion;
      if (this.weaponOffer) info.weaponOffer = this.weaponOffer;
      else if (preview) {
        // Both players can already be in the invitation even when only one is online.
        const { loadouts, teleportStock } = preview;
        info.weaponPreview = seat.slot === 0
          ? { loadouts: [loadouts[0], {}], teleportStock: [teleportStock[0], 0] }
          : { loadouts: [{}, loadouts[1]], teleportStock: [0, teleportStock[1]] };
      }
    }
    seat.client.send('info', info);
    seat.info = 'sent';
  }

  private async prepareSeats(seats: Seat[]) {
    const status = await this.data.arsenal(this.roomId);
    // A replacement connection needs its own fresh request.
    const connected = seats.filter(seat => this.seatFor(seat.client) === seat && seat.client.readyState === 1);
    if (!connected.length) return;
    if ('expired' in status) return this.disconnect(inviteExpiredCloseCode);
    if (!supportedArsenal(status.arsenal)) return this.disconnect(unsupportedWeaponLevelCloseCode);
    if (connected.length === 2) this.offerArsenal(status.arsenal);
    for (const seat of connected) {
      if (seat.info === 'loading') this.sendInfo(seat, status.arsenal);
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
    if (this.returnExpired(seat.slot)) { seat.client.leave(); return false; }
    this.returnDeadlines[seat.slot] = undefined;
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
    if (this.returnExpired(seat.slot)) { client.leave(); return; }
    seat.sceneReady = true;
    seat.visible = visible !== false;
    seat.lastPresence = Date.now();
    if (!this.started && !seat.visible) this.markAway(seat);
    else this.resumeSeat(seat);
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

  private sendBusyStatus(busy: readonly (string | null | undefined)[] = []) {
    for (const seat of this.seats.values()) {
      const current = busy[seat.slot] ?? undefined;
      if (seat.info !== 'sent' || seat.currentBattle === current) continue;
      seat.currentBattle = current;
      seat.client.send('duel-busy', { current: current ?? null });
    }
  }

  private async tryStart() {
    if (this.closing || this.started || matchMaker.state === matchMaker.MatchMakerState.SHUTTING_DOWN) return;
    if (this.markingStart) {
      // Coalesce events received during arsenal, start or cancel-start requests.
      this.startRequested = true;
      return;
    }
    const pair = [...this.seats.values()].filter(seat => seat.info && seat.client.readyState === 1);
    const current = () => pair.length === 2 && pair.every(seat =>
      this.seatFor(seat.client) === seat && seat.client.readyState === 1 && seat.info === 'sent');
    const bothReady = () => current() && pair.every(seat => seat.ready && this.assetsReady(seat));
    const preparing = pair.some(seat => seat.info === 'loading');
    if (!preparing && !bothReady()) return;
    this.markingStart = true;
    try {
      if (preparing) {
        await this.prepareSeats(pair);
        return;
      }
      const offer = this.weaponOffer;
      if (!offer) return;

      this.autoDispose = false;
      const attempt = { id: this.roomId, attemptId: randomUUID(), processId: matchMaker.processId };
      const revision = this.readinessRevision;
      // A seat can lose readiness and regain it while the same request is pending.
      this.pendingStart = {
        attemptId: attempt.attemptId, canceling: false, settled: new Deferred<void>(),
        ready: () => !this.closing && !this.started && this.readinessRevision === revision &&
          this.weaponOffer === offer && bothReady(),
      };
      const { loadouts, teleportStock } = offer;
      const status = await this.data.start({ ...attempt, arsenal: { loadouts, teleportStock } });
      if (!('attemptId' in status)) {
        if (this.closing) return;
        if ('expired' in status) return void this.disconnect(inviteExpiredCloseCode);
        if (!current()) return;
        if ('busy' in status) {
          this.sendBusyStatus(status.busy);
        } else {
          if (!supportedArsenal(status.arsenal)) return void this.disconnect(unsupportedWeaponLevelCloseCode);
          this.sendBusyStatus();
          this.offerArsenal(status.arsenal);
          // Legacy clients preload all models and send no asset acknowledgement.
          if (bothReady()) this.startRequested = true;
        }
        return;
      }
      if (status.id !== attempt.id || status.attemptId !== attempt.attemptId || status.processId !== attempt.processId) {
        throw Error('Попытка старта не подтверждена.');
      }
      if (!this.pendingStart.ready() || !this.sameArsenal(status.arsenal)) {
        this.pendingStart.canceling = true;
        await this.data.cancelStart(attempt);
        if (!this.closing) this.sendBusyStatus();
        return;
      }

      this.startAttempt = attempt;
      this.sendBusyStatus();
      const { arsenal, fighterMaxHp } = status;
      const { players } = this.rules.core.participants;
      this.rules.core.initializeHealth(players.map(({ name }, slot) => ({ name, maxHp: fighterMaxHp[slot] })));
      this.loadouts = arsenal.loadouts;
      this.physics.setLoadouts(arsenal.loadouts, arsenal.teleportStock);
      this.broadcast('duel-health', fighterMaxHp);
      this.inviteTimeout?.clear();
      this.publish();
    } catch {
      if (preparing) {
        // A failed join must not evict the player already waiting.
        for (const seat of pair) {
          if (seat.info === 'loading' && this.seatFor(seat.client) === seat) {
            seat.client.leave(duelStartUnavailableCloseCode);
          }
        }
      } else if (!this.closing) void this.disconnect(duelStartUnavailableCloseCode);
    } finally {
      this.pendingStart?.settled.resolve();
      this.pendingStart = undefined;
      this.markingStart = false;
      if (this.startRequested) {
        this.startRequested = false;
        void this.tryStart();
      }
      this.resumeAutoDispose();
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
    if (this.returnExpired(1 - slot, now)) {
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
    const [first, second] = this.returnDeadlines;
    if (first === undefined && second === undefined) return;
    return Math.max(0, Math.max(first ?? 0, second ?? 0) - Date.now());
  }

  private waitForOnlinePlayers(now = Date.now()) {
    if (this.onlinePauseMs === undefined) return false;
    const phase = this.rules.core.turn.phase;
    if (['RETREAT', 'PROJECTILE_FLIGHT', 'PHYSICS_SETTLING', 'TURN_END'].includes(phase)) return false;
    const expired = [0, 1].filter(slot => this.returnExpired(slot, now));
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
    const attempt = this.startAttempt;
    if (!result || !attempt || this.saving) return;
    this.discardMovement();
    const winnerSlot = 'winnerId' in result ? (participants.players[0].id === result.winnerId ? 0 : 1) : null;
    const reason = forfeit ?? (winnerSlot === null ? 'draw' : 'victory');
    this.saving = this.saveBattleResult({ ...attempt, winnerSlot, reason });
  }

  private async saveBattleResult(request: FinishRequest) {
    try {
      const { result } = await this.data.finish(request);
      if (this.closing) return;
      if (!result || result.kind || result.winnerSlot !== request.winnerSlot) throw Error('Результат не подтверждён.');
      this.confirmedResult = result;
      this.publish();
    } catch (error) {
      if (!this.closing) {
        const rejected = error instanceof InternalRequestError && error.rejected;
        await this.disconnect(rejected ? unsavedDuelCloseCode : unconfirmedDuelCloseCode);
      }
      return;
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
    this.unsubscribeTerrain?.();
    this.physics?.dispose();
    this.terrain?.dispose();
  }
}
