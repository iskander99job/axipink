import { Client, CloseCode, ErrorCode, MatchMakeError } from '@colyseus/sdk';
import type { Room } from '@colyseus/sdk';
import {
  duelRoom, guestAlreadyJoinedCode, InviteError, inviteExpiredCloseCode, inviteRoomIdPattern, lanPort, privateDuelRoom,
  reconnectSeconds, SessionTransferredError, snapshotIntervalMs,
} from './protocol';
import type { BattleSnapshot, Control, InputCommand, MatchInfo, TerrainUpdate } from './protocol';
import type { TerrainState } from '../terrain-state';
import { applyTerrainUpdate, terrainHash } from './terrain-sync';
import {
  clearLanTabToken, clearLanToken, savedLanToken, sharedLanToken, storeLanToken, watchLanToken,
} from './lan-resume';
import { privateGuestId } from './lan-guest';

export type LanMatch = { type: 'random' } | { type: 'create' } | { type: 'resume'; token?: string } |
  { type: 'invite'; roomId: string; token?: string };

function connectionError(code?: number) {
  return code === inviteExpiredCloseCode
    ? new InviteError('Срок действия приглашения истёк.')
    : Error('Соединение прервано.');
}

function closesSession(code?: number) {
  return code === CloseCode.CONSENTED || code === inviteExpiredCloseCode;
}

const tickMs = 1000 / 60;
const interpolationDelayMs = snapshotIntervalMs * 2;

interface ReceivedSnapshot { state: BattleSnapshot; at: number }

export class LanClient {
  private readonly received: ReceivedSnapshot[] = [];
  private terrain?: TerrainState;
  private revision = 0;
  private hash = '';
  private lastRequest = -Infinity;
  private readonly events = new EventTarget();
  private closed = false;
  private closeError?: Error;
  private renderedTick = 0;
  private restoring: boolean;
  private receivedRestoreSnapshot = false;
  private localDeadline?: number;
  private storedToken?: string;
  private readonly unsubscribers: (() => void)[];

  constructor(private readonly room: Room, readonly info: MatchInfo, resumed: boolean) {
    this.restoring = resumed && info.started;
    const privateRoom = inviteRoomIdPattern.test(room.roomId);
    if (resumed || privateRoom) this.storedToken = room.reconnectionToken;
    Object.assign(room.reconnection, { enabled: resumed || privateRoom, minUptime: 0, minDelay: 1000, maxDelay: 1000,
      maxRetries: reconnectSeconds + 8, maxEnqueuedMessages: 0 });
    this.unsubscribers = [
      room.onMessage('snapshot', (state: BattleSnapshot) => {
        if (this.closed) return;
        if (this.restoring) {
          this.received.length = 0;
          this.receivedRestoreSnapshot = true;
        }
        this.received.push({ state, at: performance.now() });
        if (this.received.length > 8) this.received.shift();
        this.room.reconnection.enabled = !state.result;
        this.saveToken(state.result ? undefined : this.room.reconnectionToken);
        this.checkTerrain();
        this.finishSync();
      }),
      room.onMessage('terrain', (update: TerrainUpdate) => this.updateTerrain(update)),
      room.onMessage('session-transferred', this.onSessionTransferred),
    ];
    if (privateRoom) {
      this.unsubscribers.push(watchLanToken(room.roomId, (token) => {
        if (!this.closed && this.storedToken && token !== this.storedToken) this.onSessionTransferred();
      }));
    }
    room.onLeave(this.disconnect);
    room.onDrop(this.onDrop);
    room.onReconnect(this.onReconnect);
  }

  get roomId() { return this.room.roomId; }
  get latest() { return this.received.at(-1)?.state; }
  get disconnected() { return this.closed; }
  get transferMessage() {
    return this.closeError instanceof SessionTransferredError ? this.closeError.message : undefined;
  }
  get paused() { return this.restoring || this.latest?.pauseMs !== undefined; }
  get pauseStatus() {
    if (this.closed || this.latest?.result || !this.paused) return;
    const received = this.received.at(-1);
    const deadline = this.restoring ? this.localDeadline :
      received && received.at + (received.state.pauseMs ?? 0);
    const seconds = Math.ceil(Math.max(0, (deadline ?? performance.now()) - performance.now()) / 1000);
    return `${this.restoring ? 'Переподключение' : 'Ожидание соперника'} · ${seconds} с`;
  }
  get canSurrender() {
    const latest = this.latest;
    return !this.closed && !this.room.reconnection.isReconnecting && this.room.connection.isOpen && !!latest && !latest.result;
  }

  surrender() {
    if (!this.canSurrender) return false;
    return this.room.request<undefined, boolean>('surrender');
  }

  private get terrainMatches() {
    const state = this.latest;
    return !!state && state.terrainRevision === this.revision && state.terrainHash === this.hash;
  }

  get terrainIndicator() { return `Terrain r${this.revision} · ${this.hash}`; }

  private readonly onDrop = () => {
    if (!this.room.reconnection.enabled) return;
    this.restoring = true;
    this.receivedRestoreSnapshot = false;
    this.localDeadline ??= performance.now() + reconnectSeconds * 1000;
    this.events.dispatchEvent(new Event('change'));
  };

  private readonly onReconnect = () => queueMicrotask(() => {
    if (this.closed) return;
    this.saveToken(this.room.reconnectionToken);
    this.lastRequest = -Infinity;
    if (this.terrain) this.room.send('ready');
  });

  onChange(listener: () => void) {
    this.events.addEventListener('change', listener);
    return () => this.events.removeEventListener('change', listener);
  }

  private saveToken(token?: string) {
    if (token === this.storedToken) return;
    if (token) storeLanToken(token);
    else if (this.storedToken) clearLanToken(this.storedToken);
    this.storedToken = token;
  }

  private finishSync() {
    const state = this.latest;
    if (this.restoring && this.receivedRestoreSnapshot && state && this.terrainMatches && this.room.connection.isOpen) {
      this.restoring = false;
      this.localDeadline = undefined;
      if (!state.result && state.pauseMs !== undefined) {
        this.room.send('restored', { revision: this.revision, hash: this.hash });
      }
    }
    this.events.dispatchEvent(new Event('change'));
  }

  private readonly onSessionTransferred = () => {
    const retrying = this.room.reconnection.isReconnecting;
    this.room.reconnection.enabled = false;
    if (this.storedToken) clearLanTabToken(this.storedToken);
    this.storedToken = undefined;
    this.endConnection(new SessionTransferredError());
    // During SDK retries, leave cancels the retry locally without sending a consented leave.
    if (retrying) void this.room.leave();
  };

  private endConnection(error: Error) {
    this.closeError = error;
    this.closed = true;
    this.events.dispatchEvent(new Event('change'));
  }

  private readonly disconnect = (code?: number) => {
    if (this.closed) return;
    const shared = this.storedToken && sharedLanToken(this.roomId);
    if (shared && shared !== this.storedToken) {
      this.onSessionTransferred();
      return;
    }
    // A closed transport can still have a valid seat on the server.
    if (closesSession(code)) this.saveToken();
    this.endConnection(connectionError(code));
  };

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
        if (!this.closed && (!this.terrainMatches || this.restoring)) return;
        clear();
        if (this.closed) reject(this.closeError ?? connectionError());
        else resolve();
      };
      const aborted = () => { clear(); reject(signal.reason); };
      signal.addEventListener('abort', aborted, { once: true });
      this.events.addEventListener('change', changed);
      if (this.room.connection.isOpen && !this.room.reconnection.isReconnecting) this.room.send('ready');
    });
  }

  private updateTerrain(update: TerrainUpdate) {
    if (!this.terrain || update.revision < this.revision) return;
    if (!update.full && update.revision !== this.revision + 1) {
      this.requestTerrain();
      return;
    }
    try {
      this.hash = applyTerrainUpdate(this.terrain, update);
      if (this.hash === update.hash) this.revision = update.revision;
      else if (update.full) throw Error('Геометрия грунта не совпадает с сервером.');
      else this.requestTerrain();
      this.finishSync();
    } catch (error) {
      console.error(error);
      this.saveToken();
      this.disconnect();
      void this.room.leave();
    }
  }

  checkTerrain() {
    const latest = this.latest;
    if (latest && (latest.terrainRevision > this.revision ||
        (latest.terrainRevision === this.revision && latest.terrainHash !== this.hash))) {
      this.requestTerrain();
    }
  }

  private requestTerrain() {
    const now = performance.now();
    if (this.closed || !this.room.connection.isOpen || now - this.lastRequest < 1100) return;
    this.lastRequest = now;
    this.room.send('terrain-request');
  }

  send(command: Control) {
    const latest = this.latest;
    if (this.closed || this.paused || !this.terrainMatches || !this.room.connection.isOpen || !latest || latest.result) return false;
    const payload: InputCommand = { ...command, turn: latest.turn, characterId: this.info.fighters[this.info.slot].id };
    this.room.send('input', payload);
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

  drainCues() { return this.received.flatMap(({ state }) => state.cues.splice(0)); }

  dispose(preserve = false) {
    const alreadyClosed = this.closed;
    this.closed = true;
    this.room.onLeave.remove(this.disconnect);
    this.room.onDrop.remove(this.onDrop);
    this.room.onReconnect.remove(this.onReconnect);
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    if (alreadyClosed) return;
    if (preserve && this.latest && !this.latest.result) {
      // Page teardown closes the socket without forfeiting the reserved seat.
      return;
    }
    this.saveToken();
    void this.room.leave();
  }
}

export async function joinLan(signal: AbortSignal, match: LanMatch) {
  if (match.type === 'invite' && !inviteRoomIdPattern.test(match.roomId)) {
    throw new InviteError('Недействительная ссылка-приглашение.');
  }
  const endpoint = new URL(location.origin);
  endpoint.port = String(lanPort);
  const connectSignal = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
  const client = new Client(endpoint.origin, {
    fetchFn: (url, options) => fetch(url, { ...options, signal: connectSignal }),
  });
  const token = match.type === 'resume' ? match.token ?? savedLanToken() :
    match.type === 'invite' ? match.token ?? savedLanToken(match.roomId) : null;
  if ((match.type === 'resume' || match.type === 'invite') && match.token &&
      savedLanToken(match.type === 'invite' ? match.roomId : undefined) !== match.token) {
    throw new SessionTransferredError();
  }
  if (match.type === 'resume' && !token) throw Error('Нет сохранённого подключения.');
  let room: Room;
  try {
    if (token) room = await client.reconnect(token);
    else if (match.type === 'create' || match.type === 'invite') {
      const guestId = await privateGuestId();
      connectSignal.throwIfAborted();
      room = match.type === 'create'
        ? await client.create(privateDuelRoom, { guestId })
        : await client.joinById(match.roomId, { guestId });
    } else room = await client.joinOrCreate(duelRoom);
  } catch (error) {
    if (error instanceof MatchMakeError) {
      const unavailable = error.code === ErrorCode.MATCHMAKE_INVALID_ROOM_ID ||
        error.code === ErrorCode.MATCHMAKE_EXPIRED;
      if (token && unavailable) {
        const [roomId] = token.split(':', 1);
        const shared = sharedLanToken(roomId);
        if (shared && shared !== token) {
          clearLanTabToken(token);
          throw new SessionTransferredError();
        }
        clearLanToken(token);
        if (inviteRoomIdPattern.test(roomId)) {
          throw new InviteError('Бой завершён или время переподключения истекло.');
        }
      }
      if (match.type === 'invite') {
        if (error.code === guestAlreadyJoinedCode) {
          throw new InviteError('Место в этом поединке уже занято. Если бой открыт в другой вкладке, вернитесь в неё.');
        }
        if (error.code === inviteExpiredCloseCode) throw connectionError(error.code);
        // Colyseus returns the same code for a missing room and a locked room.
        if (error.message.endsWith('is locked')) {
          throw new InviteError('Комната уже занята или бой завершён.');
        }
        if (error.message.endsWith('is already full.')) {
          throw new InviteError('Комната поединка уже заполнена.');
        }
        if (unavailable) throw new InviteError('Ссылка недействительна или срок приглашения истёк.');
      }
    }
    throw error;
  }
  room.reconnection.enabled = false;
  const rememberSession = !!token || inviteRoomIdPattern.test(room.roomId);
  if (rememberSession) storeLanToken(room.reconnectionToken);
  try {
    connectSignal.throwIfAborted();
    const info = await new Promise<MatchInfo>((resolve, reject) => {
      const clear = () => {
        unsubscribe();
        unsubscribeTransfer();
        room.onLeave.remove(left);
        connectSignal.removeEventListener('abort', abort);
      };
      const unsubscribe = room.onMessage('info', (data: MatchInfo) => { clear(); resolve(data); });
      const unsubscribeTransfer = room.onMessage('session-transferred', () => {
        clear();
        reject(new SessionTransferredError());
      });
      const left = (code: number) => {
        clear();
        if (rememberSession && closesSession(code)) clearLanToken(room.reconnectionToken);
        reject(connectionError(code));
      };
      const abort = () => { clear(); reject(connectSignal.reason); };
      connectSignal.addEventListener('abort', abort, { once: true });
      room.onLeave(left);
      room.send('info');
    });
    return new LanClient(room, info, !!token);
  } catch (error) {
    if (error instanceof SessionTransferredError) {
      clearLanTabToken(room.reconnectionToken);
    } else if (signal.aborted || !rememberSession) {
      if (rememberSession) clearLanToken(room.reconnectionToken);
      void room.leave();
    } else if (room.connection.isOpen) {
      // A failure while loading match info must leave the seat available for reconnect.
      void room.leave(false);
    }
    throw error;
  }
}
