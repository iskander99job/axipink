import { hasWeaponLevel, supportedArsenal } from '../../shared/game/weapons/weapon-catalog';
import { Client, CloseCode, ServerError } from '@colyseus/sdk';
import { DuelAlreadyOpenError, duelConfig, interruptedDuelMessage, invalidDuelInvite } from '../../shared/game/network/duel-config';
import type { Room } from '@colyseus/sdk';
import type { DuelSeat } from '../../shared/api/duel-seat';
import { DuelInviteError } from './duel-invites';
import {
  duelAlreadyOpenCloseCode, inviteExpiredCloseCode, movementPredictionVersion, snapshotIntervalMs,
  duelStartUnavailableCloseCode, unconfirmedDuelCloseCode, unsavedDuelCloseCode, unsupportedWeaponLevelCloseCode, weaponAssetsInvalidated, weaponAssetsVersion,
} from '../../shared/game/network/protocol';
import type { BattleSnapshot, Control, InputCommand, MatchInfo, SequencedMove, WeaponAssetOffer } from '../../shared/game/network/protocol';
import type { TerrainUpdate } from '../../shared/game/network/terrain-update';
import type { TerrainState } from '../../shared/game/terrain/terrain-state';
import type { PresentationCue } from '../../shared/game/battle/presentation-cue';
import { loadRapier } from '../client-rapier';
import { maps } from '../../shared/game/maps/maps';
import { MovementPrediction } from './movement-prediction';
import { InputHistory } from './input-history';
import type { PendingMove } from './input-history';
import { applyTerrainUpdate, terrainHash } from '../../shared/game/terrain/terrain-sync';

const unsupportedWeapons = 'Уровни оружия не совпадают с версией игры. Обновите игру или попробуйте позже.';

function connectionError(code?: number) {
  if (code === CloseCode.SERVER_SHUTDOWN) return Error(interruptedDuelMessage);
  if (code === duelStartUnavailableCloseCode) return new DuelInviteError('Игровой сервер временно недоступен. Попробуйте открыть поединок позже.');
  if (code === unsavedDuelCloseCode) return Error('Не удалось сохранить результат боя');
  if (code === unconfirmedDuelCloseCode) return Error('Не удалось подтвердить результат. Откройте поединок позже.');
  if (code === unsupportedWeaponLevelCloseCode) return Error(unsupportedWeapons);
  if (code === duelAlreadyOpenCloseCode) return new DuelAlreadyOpenError();
  return code === inviteExpiredCloseCode
    ? Error(invalidDuelInvite)
    : Error('Соединение прервано.');
}

const tickMs = 1000 / 60;
const surrenderResultTimeoutMs = 45_000;
const interpolationDelayMs = snapshotIntervalMs * 2;
const snapshotGapMs = snapshotIntervalMs * 5;
const maxPredictionSnapshotAgeMs = snapshotIntervalMs * 7;
const timingWindow = 5;
const maxTimingAdjustmentMs = 4;
const maxRoundTripSampleMs = 2000;
const pingIntervalMs = 2000;
const pingExpiryMs = 5000;
const emptyCues: readonly PresentationCue[] = [];

class RecentTiming {
  private readonly samples: number[] = [];
  private readonly sorted: number[] = [];

  add(value: number) {
    if (this.samples.length === timingWindow) this.samples.shift();
    this.samples.push(value);
  }

  median() {
    this.sorted.length = this.samples.length;
    if (!this.sorted.length) return 0;
    for (let i = 0; i < this.samples.length; i++) this.sorted[i] = this.samples[i];
    this.sorted.sort((a, b) => a - b);
    const middle = Math.floor(this.sorted.length / 2);
    return this.sorted.length % 2 ? this.sorted[middle] :
      (this.sorted[middle - 1] + this.sorted[middle]) / 2;
  }

  clear() { this.samples.length = 0; }
}


function newerSnapshot(state: BattleSnapshot, previous: BattleSnapshot | undefined) {
  return Number.isSafeInteger(state.tick) && state.tick >= 0 &&
    Number.isSafeInteger(state.sequence) && state.sequence >= 0 &&
    Number.isSafeInteger(state.turn) && state.turn >= 0 &&
    (!previous || (state.turn >= previous.turn && (state.tick > previous.tick ||
      (state.tick === previous.tick && state.sequence > previous.sequence))));
}

interface ReceivedSnapshot { state: BattleSnapshot; at: number; acknowledgedMove?: PendingMove }

export class BattleClient {
  private inputHistory = new InputHistory();
  private reconnectTimer?: number;
  private readonly received: ReceivedSnapshot[] = [];
  private terrain?: TerrainState;
  private prediction?: MovementPrediction;
  private loadingPrediction = false;
  private retryPredictionAt = 0;
  private readonly predictionArrivals = new RecentTiming();
  private readonly predictionRoundTrips = new RecentTiming();
  private predictionOffset?: number;
  private terrainGap = false;
  private predictionAfter = -Infinity;
  private revision = 0;
  private hash = '';
  private pauseSeconds = -1;
  private pauseCountdown = '';
  private lastRequest = -Infinity;
  private pingState?: {
    nextAt: number;
    pending: boolean;
    sample?: { ms: number; receivedAt: number };
  };
  private readonly events = new EventTarget();
  private closed = false;
  private disposed = false;
  private matchHealth: 'waiting' | 'awaiting-snapshot' | 'ready' = 'waiting';
  private surrenderSubmitted = false;
  private surrenderUnconfirmed = false;
  private closeError?: Error;
  private resultNotConfirmed = false;
  private renderedTick = 0;
  private offer?: WeaponAssetOffer;
  private latestOfferVersion = 0;
  private preparedVersion?: number;
  private confirmedVersion?: number;
  private scenePresented = false;
  private readonly unsubscribers: (() => void)[];

  constructor(private readonly room: Room, readonly info: MatchInfo) {
    if (this.selectiveWeaponAssets) {
      if ((info.weaponPreview && !supportedArsenal(info.weaponPreview)) ||
          (info.weaponOffer && (!Number.isSafeInteger(info.weaponOffer.version) || info.weaponOffer.version < 1 ||
            !supportedArsenal(info.weaponOffer)))) throw Error(unsupportedWeapons);
      this.offer = info.weaponOffer;
      this.latestOfferVersion = this.offer?.version ?? 0;
    }
    this.unsubscribers = [
      room.onMessage('snapshot', (state: BattleSnapshot) => {
        const slot = this.info.slot;
        const prior = this.received.at(-1);
        const previous = prior?.state;
        if (!newerSnapshot(state, previous) || !this.inputHistory.acceptsSnapshot(state, slot)) return;
        if (state.loadouts?.some(loadout => Object.entries(loadout).some(([id, level]) => !hasWeaponLevel(id, level))) ||
            state.bazookaLevels?.some(level => !hasWeaponLevel('bazooka', level))) {
          this.disconnect(unsupportedWeaponLevelCloseCode);
          void this.room.leave();
          return;
        }
        const at = performance.now();
        if (prior && at - prior.at > snapshotGapMs) this.prediction?.noteSnapshotGap();
        const acknowledgedMove = this.inputHistory.commandForAck(state.lastProcessedInputSeq?.[slot]);
        const sameAck = state.turn === previous?.turn &&
          state.inputSessions?.[slot] === previous?.inputSessions?.[slot] &&
          state.lastProcessedInputSeq?.[slot] === previous?.lastProcessedInputSeq?.[slot];
        const move = acknowledgedMove ?? (sameAck ? this.received.at(-1)?.acknowledgedMove : undefined);
        if (previous && state.fighters[slot]?.teleportSequence !== previous.fighters[slot]?.teleportSequence) {
          this.resetPrediction('Teleport');
        }
        this.observePredictionTime(state, previous, at, acknowledgedMove);
        this.inputHistory.observe(state, slot);
        // The server sends full terrain before its ready snapshot. Do not
        // interpolate across the disconnect or resume input on the old state.
        if (this.reconnecting && !this.terrainGap && state.terrainRevision === this.revision && state.terrainHash === this.hash) {
          this.clearReconnectTimer();
          this.received.length = 0;
        }
        this.received.push({ state, at, acknowledgedMove: move });
        if (this.received.length > 8) this.received.shift();
        // A rejoining player gets the maxima in info and may first see the initialized loadouts.
        if (this.matchHealth === 'awaiting-snapshot' || state.loadouts !== undefined || state.tick > 0 ||
            state.phase !== 'BATTLE_START' || state.pauseMs !== undefined) {
          this.matchHealth = 'ready';
          this.room.reconnection.enabled = this.scenePresented && !state.result;
        }
        this.checkTerrain();
        this.finishSync();
      }),
      room.onMessage('weapon-assets', (offer: WeaponAssetOffer) => {
        if (!this.selectiveWeaponAssets || this.closed || !Number.isSafeInteger(offer?.version) ||
            offer.version <= this.latestOfferVersion) return;
        if (!supportedArsenal(offer)) {
          this.failWeaponAssets(Error(unsupportedWeapons));
          return;
        }
        this.offer = offer;
        this.latestOfferVersion = offer.version;
        this.preparedVersion = this.confirmedVersion = undefined;
        this.events.dispatchEvent(new Event('change'));
      }),
      room.onMessage(weaponAssetsInvalidated, (version: unknown) => {
        if (!this.selectiveWeaponAssets || this.closed || !this.offer || version !== this.offer.version) return;
        this.offer = undefined;
        this.preparedVersion = this.confirmedVersion = undefined;
        this.events.dispatchEvent(new Event('change'));
      }),
      room.onMessage('terrain', (update: TerrainUpdate) => this.updateTerrain(update)),
      room.onMessage('duel-health', (maxima: MatchInfo['fighterMaxHp']) => {
        this.info.fighterMaxHp = maxima;
        if (this.matchHealth === 'waiting') this.matchHealth = 'awaiting-snapshot';
      }),
      room.onMessage('duel-profiles', (players: MatchInfo['players']) => { this.info.players = players; }),
      room.onMessage('duel-busy', (state: { current: string | null }) => {
        this.currentBattle = state.current ?? undefined;
      }),
    ];
    const presence = () => {
      if (this.connected && this.latest && !this.latest.result) room.send('presence', !document.hidden);
    };
    const timer = window.setInterval(() => { if (!document.hidden) presence(); }, 2000);
    document.addEventListener('visibilitychange', presence);
    this.unsubscribers.push(() => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', presence);
    });
    room.onLeave(this.disconnect);
    room.onDrop(this.onDrop);
    room.onReconnect(this.onReconnect);
  }

  currentBattle?: string;

  get selectiveWeaponAssets() { return this.info.weaponAssetsVersion === weaponAssetsVersion; }
  get weaponOffer() { return this.offer; }
  get weaponAssetsAvailable() {
    return !this.selectiveWeaponAssets || (!!this.offer && this.preparedVersion === this.offer.version);
  }

  prepareWeaponVersion(version: number) {
    if (this.offer?.version !== version || this.closed) return;
    this.preparedVersion = version;
    this.confirmWeaponAssets();
  }

  sceneRendered() {
    this.scenePresented = true;
    this.room.reconnection.enabled = this.hasMatchHealth;
    this.confirmWeaponAssets();
  }

  private confirmWeaponAssets() {
    const version = this.offer?.version;
    if (version === undefined || !this.scenePresented || !this.terrainMatches || !this.connected ||
        this.preparedVersion !== version || this.confirmedVersion === version) return;
    this.room.send('weapon-assets-ready', version);
    this.confirmedVersion = version;
  }

  failWeaponAssets(error: unknown) {
    if (this.closed) return;
    this.close(error instanceof Error ? error : Error('Не удалось подготовить модели оружия.'));
    void this.room.leave();
  }

  get latest() { return this.received.at(-1)?.state; }
  get hasMatchHealth() { return this.matchHealth === 'ready'; }
  get disconnected() { return this.closed; }
  get disconnectMessage() {
    return this.closeError?.message ?? 'Соединение прервано';
  }
  get reconnecting() { return this.reconnectTimer !== undefined; }
  get paused() { return this.reconnecting || this.latest?.pauseMs !== undefined; }
  get pauseStatus() {
    if (this.reconnecting) return 'Восстанавливаем соединение…';
    if (this.latest?.phase === 'BATTLE_START') {
      if (this.currentBattle) return 'У вас уже идёт бой. Вернитесь в меню';
      return 'Ждём соперника';
    }
    if (!this.paused && this.latest && this.latest.activeSlot !== this.info.slot && !this.latest.result) return 'Ход соперника';
    if (this.closed || this.latest?.result || !this.paused) return;
    const received = this.received.at(-1);
    const deadline = received && received.at + (received.state.pauseMs ?? 0);
    const seconds = Math.ceil(Math.max(0, (deadline ?? performance.now()) - performance.now()) / 1000);
    if (seconds !== this.pauseSeconds) {
      this.pauseSeconds = seconds;
      this.pauseCountdown = `Ожидание соперника · ${seconds} с`;
    }
    return this.pauseCountdown;
  }
  get terrainMatches() {
    const state = this.latest;
    return !this.terrainGap && !!state && state.terrainRevision === this.revision && state.terrainHash === this.hash;
  }

  get connected() { return !this.closed && !this.reconnecting && this.room.connection.isOpen; }

  samplePing() {
    if (!this.connected || document.hidden) return;
    const now = performance.now();
    const ping = this.pingState ??= { nextAt: 0, pending: false };
    // Colyseus stores one callback for PING replies on the room.
    if (!ping.pending && now >= ping.nextAt) {
      ping.pending = true;
      ping.nextAt = now + pingIntervalMs;
      this.room.ping((ms) => {
        ping.pending = false;
        if (this.pingState !== ping || ping.nextAt === 0 || !this.connected || document.hidden || ms >= pingExpiryMs) return;
        ping.sample = { ms, receivedAt: performance.now() };
      });
    }
    if (ping.sample && now - ping.sample.receivedAt < pingExpiryMs) return ping.sample.ms;
  }

  resetPing() {
    if (!this.pingState) return;
    // Discard the result of an in-flight ping while keeping its slot until the reply or disconnect.
    this.pingState.nextAt = 0;
    this.pingState.sample = undefined;
  }

  get latestSnapshotAt() { return this.received.at(-1)?.at ?? -Infinity; }
  get waterConfirmationUntil() { return this.prediction?.waterConfirmationUntil ?? 0; }
  get predictionInterruption() { return this.prediction?.resetReason; }

  canHoldVisualPosition(x: number, y: number) {
    return this.prediction?.canHoldVisualPosition(x, y) === true;
  }

  canOffsetVisualPosition(x: number, y: number, dx: number, dy: number) {
    return this.terrainMatches && this.prediction?.canOffsetVisualPosition(x, y, dx, dy) === true;
  }

  bridgePrediction(now: number, x: number, y: number) {
    this.prediction?.bridgeRenderPosition(now, x, y);
  }

  suspendPrediction() {
    this.inputHistory.clear();
    this.resetPrediction();
  }

  resumePrediction() {
    this.predictionAfter = performance.now();
    this.resetPrediction();
  }

  get predictedMovement() { return this.prediction?.state; }
  get predictedPose() { return this.prediction?.renderPose; }

  private observePredictionTime(state: BattleSnapshot, previous: BattleSnapshot | undefined, at: number, move?: PendingMove) {
    if (state.movementPredictionVersion !== movementPredictionVersion) return;
    const slot = this.info.slot;
    const session = state.inputSessions?.[slot];
    const sameSession = !!session && session === previous?.inputSessions?.[slot];
    if (!sameSession) this.predictionRoundTrips.clear();
    if (!sameSession || state.turn !== previous?.turn || state.pauseMs !== undefined) this.resetPredictionClock();
    if (state.pauseMs !== undefined || state.result || state.activeSlot !== slot || !state.canMove) return;
    if (sameSession && state.turn === previous?.turn) {
      const sentAt = move?.sentAt;
      const processed = state.lastProcessedInputTick?.[slot];
      if (sentAt !== undefined && processed !== undefined && Number.isSafeInteger(processed) &&
          processed >= 0 && processed <= state.tick) {
        // Exclude the wait between processing the input and publishing its ACK.
        const roundTrip = at - sentAt - (state.tick - processed) * tickMs;
        if (roundTrip >= 0 && roundTrip <= maxRoundTripSampleMs) this.predictionRoundTrips.add(roundTrip);
      }
    }
    if (this.predictionOffset !== undefined && state.tick === previous?.tick) return;
    this.predictionArrivals.add(at - state.tick * tickMs);
    // Arrival minus the round trip projects the server onto the sender's input phase.
    const offset = this.predictionArrivals.median() - this.predictionRoundTrips.median();
    // Adjust only the projection of server ticks. The local 60 Hz clock keeps its epoch.
    this.predictionOffset = this.predictionOffset === undefined ? offset : this.predictionOffset +
      Math.max(-maxTimingAdjustmentMs, Math.min(maxTimingAdjustmentMs, offset - this.predictionOffset));
  }

  private resetPredictionClock() {
    this.predictionArrivals.clear();
    this.predictionOffset = undefined;
  }

  resetPrediction(reason = 'Hidden') {
    this.prediction?.reset(reason);
  }

  advancePrediction(now: number) {
    if (!this.prediction) return;
    const received = this.received.at(-1);
    if (!received || now - received.at > maxPredictionSnapshotAgeMs || document.hidden ||
        !this.room.connection.isOpen || !this.inputHistory.continuous) {
      this.resetPrediction(document.hidden ? 'Hidden' : !this.room.connection.isOpen ? 'Connection' :
        !this.inputHistory.continuous ? 'Input history' : 'Stale snapshot');
      return;
    }
    if (now - received.at > snapshotGapMs) this.prediction.noteSnapshotGap();
    try {
      this.prediction.advance(now, this.inputHistory.pending, this.info.fighters[this.info.slot].id);
    } catch (error) {
      this.disablePrediction(error);
    }
  }

  private syncPrediction() {
    const snapshot = this.latest;
    const slot = this.info.slot;
    const session = this.inputHistory.inputSession;
    const ack = snapshot?.lastProcessedInputSeq?.[slot];
    if (!snapshot || snapshot.movementPredictionVersion !== movementPredictionVersion ||
        !session || snapshot.inputSessions?.[slot] !== session || ack === undefined || !this.inputHistory.continuous ||
        !this.terrainMatches || this.closed || !this.room.connection.isOpen || this.paused || document.hidden ||
        snapshot.result || snapshot.activeSlot !== slot || !snapshot.fighters[slot]?.visible ||
        snapshot.fighters[slot].hp <= 0) {
      this.resetPrediction(snapshot?.result ? 'Battle ended' : this.closed || !this.room.connection.isOpen ? 'Connection' :
        this.paused ? 'Pause' : document.hidden ? 'Hidden' : !this.terrainMatches ? 'Terrain' :
        !this.inputHistory.continuous || !session ? 'Input history' :
        snapshot?.movementPredictionVersion !== movementPredictionVersion ? 'Unsupported' : 'Turn / phase');
      return;
    }
    const now = performance.now();
    const received = this.received.at(-1)!;
    if (received.at < this.predictionAfter || now - received.at > maxPredictionSnapshotAgeMs || now < this.retryPredictionAt) return;
    if (this.prediction) {
      if (!snapshot.canMove || (snapshot.phase !== 'PLAYER_CONTROL' && snapshot.phase !== 'RETREAT')) {
        if (snapshot.canMove || !this.prediction.continuePhaseJump(snapshot, session, received.at)) {
          this.resetPrediction('Turn / phase');
        }
        return;
      }
      const serverAt = this.predictionOffset === undefined ? received.at :
        Math.min(received.at, snapshot.tick * tickMs + this.predictionOffset);
      try {
        this.prediction.sync(snapshot, session, ack, serverAt, received.at,
          received.acknowledgedMove, snapshot.lastProcessedInputTick?.[slot]);
      } catch (error) {
        this.disablePrediction(error);
      }
    } else if (!this.loadingPrediction && snapshot.canMove && snapshot.movementPrediction) {
      this.loadingPrediction = true;
      void loadRapier().then((api) => {
        if (this.closed || !this.terrain) return;
        this.prediction = new MovementPrediction(api, this.terrain, maps[this.info.mapId], slot);
        this.syncPrediction();
      }).catch((error: unknown) => this.disablePrediction(error)).finally(() => {
        this.loadingPrediction = false;
      });
    }
  }

  private disablePrediction(error: unknown) {
    this.retryPredictionAt = performance.now() + 1000;
    this.prediction?.reset('Physics error');
    this.prediction?.dispose();
    this.prediction = undefined;
    console.warn('Локальная симуляция движения отключена.', error);
  }

  private readonly onDrop = () => {
    this.pingState = undefined;
    if (this.closed || this.surrenderSubmitted || this.latest?.result) this.room.reconnection.enabled = false;
    if (!this.room.reconnection.enabled) return;
    // The SDK also emits onDrop for failed retries. Never restart the window.
    this.reconnectTimer ??= window.setTimeout(() => {
      this.disconnect();
      void this.room.leave();
    }, duelConfig.reconnectSeconds * 1000);
    this.terrainGap = true;
    this.resetPredictionClock();
    this.predictionRoundTrips.clear();
    this.resetPrediction('Connection');
    this.inputHistory.clear();
    this.events.dispatchEvent(new Event('change'));
  };

  private readonly onReconnect = () => {
    this.inputHistory = new InputHistory();
    // The last assets acknowledgement may have been lost with the socket.
    this.confirmedVersion = undefined;
    // Colyseus 0.18 acknowledges JOIN_ROOM after invoking onReconnect.
    queueMicrotask(() => this.sendReady());
  };

  private sendReady() {
    if (!this.closed && this.room.connection.isOpen) {
      this.room.send('ready', this.selectiveWeaponAssets ? !document.hidden : undefined);
    }
  }

  private clearReconnectTimer() {
    window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
  }

  onChange(listener: () => void) {
    this.events.addEventListener('change', listener);
    return () => this.events.removeEventListener('change', listener);
  }

  private finishSync() {
    this.syncPrediction();
    this.confirmWeaponAssets();
    this.events.dispatchEvent(new Event('change'));
  }

  private readonly disconnect = (code?: number) => {
    this.resultNotConfirmed = code === unconfirmedDuelCloseCode || code === unsavedDuelCloseCode;
    this.close(connectionError(code));
  };

  private close(error: Error) {
    if (this.closed) return;
    this.resetPrediction('Connection');
    this.inputHistory.clear();
    this.clearReconnectTimer();
    this.closeError = error;
    this.closed = true;
    this.events.dispatchEvent(new Event('change'));
  }

  checkConnection() {
    if (!this.connected) throw this.closeError ?? connectionError();
  }

  async ready(terrain: TerrainState, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.closed) throw this.closeError ?? connectionError();
    this.terrain = terrain;
    this.hash = terrainHash(terrain);
    await new Promise<void>((resolve, reject) => {
      const clear = () => {
        this.events.removeEventListener('change', changed);
        signal.removeEventListener('abort', aborted);
      };
      const changed = () => {
        if (!this.closed && !this.terrainMatches) return;
        clear();
        if (this.closed) reject(this.closeError ?? connectionError());
        else resolve();
      };
      const aborted = () => { clear(); reject(signal.reason); };
      signal.addEventListener('abort', aborted, { once: true });
      this.events.addEventListener('change', changed);
      this.sendReady();
    });
  }

  private updateTerrain(update: TerrainUpdate) {
    if (!this.terrain || update.revision < this.revision || (this.reconnecting && this.terrainGap && !update.full)) return;
    if (!update.full && update.revision !== this.revision + 1) {
      this.terrainGap = true;
      this.resetPrediction('Terrain');
      this.requestTerrain();
      this.events.dispatchEvent(new Event('change'));
      return;
    }
    try {
      this.hash = applyTerrainUpdate(this.terrain, update);
      if (this.hash === update.hash) {
        this.revision = update.revision;
        this.terrainGap = false;
      } else if (update.full) throw Error('Геометрия грунта не совпадает с сервером.');
      else {
        this.terrainGap = true;
        this.requestTerrain();
      }
      this.finishSync();
    } catch (error) {
      console.error(error);
      this.disconnect();
      void this.room.leave();
    }
  }

  checkTerrain() {
    const latest = this.latest;
    if (latest && (this.terrainGap || latest.terrainRevision > this.revision ||
        (latest.terrainRevision === this.revision && latest.terrainHash !== this.hash))) {
      this.requestTerrain();
    }
  }

  private requestTerrain() {
    const now = performance.now();
    if (!this.connected || now - this.lastRequest < 1100) return;
    this.lastRequest = now;
    this.room.send('terrain-request');
  }

  get canSurrender() {
    const latest = this.latest;
    return this.connected && !!latest && latest.phase !== 'BATTLE_START' && !latest.result && !this.surrenderSubmitted;
  }

  get surrenderNeedsRecovery() {
    return !this.resultNotConfirmed && this.surrenderSubmitted && !this.latest?.result && (this.surrenderUnconfirmed || !this.connected);
  }

  async surrender() {
    const latest = this.latest;
    if (!latest || !this.canSurrender) return false;
    this.surrenderSubmitted = true;
    const payload: InputCommand = { type: 'surrender', turn: latest.turn, characterId: this.info.fighters[this.info.slot].id };
    try {
      const accepted = await this.room.request<InputCommand, boolean | undefined>('input', payload);
      if (accepted === false && this.connected && !this.latest?.result) {
        this.surrenderSubmitted = false;
        return false;
      }
      if (accepted === true) await this.waitForSurrenderResult();
    } catch { /* The server can finish the duel even if the request times out locally. */ }
    this.surrenderUnconfirmed = !this.latest?.result;
    return true;
  }

  private waitForSurrenderResult() {
    if (this.latest?.result || !this.connected) return Promise.resolve();
    return new Promise<void>(resolve => {
      const done = () => {
        unsubscribe();
        window.clearTimeout(timer);
        resolve();
      };
      const unsubscribe = this.onChange(() => {
        if (this.latest?.result || !this.connected) done();
      });
      const timer = window.setTimeout(done, surrenderResultTimeoutMs);
    });
  }

  async leaveForRecovery() {
    let timer: number | undefined;
    try {
      await Promise.race([
        this.room.leave().catch(() => undefined),
        new Promise<void>(resolve => { timer = window.setTimeout(resolve, 2000); }),
      ]);
    } finally {
      window.clearTimeout(timer);
    }
  }

  send(command: Control) {
    const latest = this.latest;
    if (this.closed || this.paused || !this.terrainMatches || !this.room.connection.isOpen || !latest || latest.result) return false;
    const payload: InputCommand = { ...command, turn: latest.turn, characterId: this.info.fighters[this.info.slot].id };
    if (payload.type !== 'move' || !this.inputHistory.supportsSequencing) {
      this.room.send('input', payload);
      return true;
    }
    const inputSession = this.inputHistory.inputSession;
    const inputSeq = this.inputHistory.nextSequence;
    if (!inputSession || !Number.isSafeInteger(inputSeq)) return false;
    const move: SequencedMove = { ...payload, inputSession, inputSeq };
    const sentAt = performance.now();
    try {
      this.room.send('input', move);
    } catch {
      return false;
    }
    const sentMove = {
      inputSeq, sentAt, turn: move.turn, characterId: move.characterId, direction: move.direction, jump: move.jump,
    };
    this.inputHistory.record(sentMove);
    if (this.inputHistory.continuous) this.prediction?.accept(inputSession, sentMove);
    else this.resetPrediction('Input history');
    return true;
  }

  interpolation(now: number) {
    const latest = this.received.at(-1);
    if (!latest) return;
    const estimate = latest.state.tick + (now - latest.at - interpolationDelayMs) / tickMs;
    const target = this.renderedTick = Math.min(latest.state.tick, Math.max(this.renderedTick, estimate));
    let previous = this.received[0];
    for (const next of this.received) {
      if (next.state.tick >= target) {
        const gap = next.state.tick - previous.state.tick;
        return { from: previous.state, to: next.state,
          alpha: gap > 0 ? Math.max(0, Math.min(1, (target - previous.state.tick) / gap)) : 1 };
      }
      previous = next;
    }
    return { from: latest.state, to: latest.state, alpha: 1 };
  }

  drainCues(): readonly PresentationCue[] {
    let cues: PresentationCue[] | undefined;
    for (const { state } of this.received) {
      if (!state.cues.length) continue;
      cues ??= [];
      for (const cue of state.cues) cues.push(cue);
      state.cues.length = 0;
    }
    return cues ?? emptyCues;
  }

  dispose(preserve = false) {
    if (this.disposed) return;
    this.disposed = true;
    this.prediction?.dispose();
    this.prediction = undefined;
    this.inputHistory.clear();
    this.closed = true;
    if (this.surrenderSubmitted) this.events.dispatchEvent(new Event('change'));
    this.room.onLeave.remove(this.disconnect);
    this.room.onDrop.remove(this.onDrop);
    this.room.onReconnect.remove(this.onReconnect);
    this.clearReconnectTimer();
    this.room.reconnection.enabled = false;
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    if (preserve && this.latest && !this.latest.result && !this.room.reconnection.isReconnecting) {
      // Page teardown closes the socket so the server can mark the participant away.
      return;
    }
    void this.room.leave();
  }
}

export async function connectCreatorDuel(gameUrl: string, seat: DuelSeat, signal: AbortSignal) {
  signal.throwIfAborted();
  const join = new Client(gameUrl).consumeSeatReservation(seat);
  const room = await new Promise<Room>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    void join.then(joined => {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) void joined.leave();
      else resolve(joined);
    }, error => {
      signal.removeEventListener('abort', abort);
      reject(error instanceof ServerError && error.code === duelAlreadyOpenCloseCode ? connectionError(error.code) : error);
    });
  });

  // Enable automatic return only once the battle and local scene are ready.
  room.reconnection.enabled = false;
  room.reconnection.minUptime = 0;
  room.reconnection.maxEnqueuedMessages = 0;
  try {
    signal.throwIfAborted();
    const info = await new Promise<MatchInfo>((resolve, reject) => {
      const clear = () => {
        unsubscribe();
        room.onLeave.remove(left);
        signal.removeEventListener('abort', abort);
      };
      // During rollout the client can also connect to the previous server.
      const unsubscribe = room.onMessage('info', (data: MatchInfo | (Omit<MatchInfo, 'fighterMaxHp'> & { maxHp: number })) => {
        clear();
        if ('fighterMaxHp' in data) resolve(data);
        else {
          const { maxHp, ...match } = data;
          resolve({ ...match, fighterMaxHp: match.fighters.map(() => maxHp) });
        }
      });
      const left = (code: number) => { clear(); reject(connectionError(code)); };
      const abort = () => { clear(); reject(signal.reason); };
      signal.addEventListener('abort', abort, { once: true });
      room.onLeave(left);
      room.send('info', weaponAssetsVersion);
    });
    return new BattleClient(room, info);
  } catch (error) {
    void room.leave();
    throw error;
  }
}
