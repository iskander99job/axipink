import { Client, ErrorCode, MatchMakeError, ServerError } from '@colyseus/sdk';
import type { Room } from '@colyseus/sdk';
import { duelRoom, inviteIdPattern, inviteRoom, lanPort, lanResumeKey, reconnectSeconds, snapshotIntervalMs } from './protocol';
import type { BattleSnapshot, Control, InputCommand, MatchInfo, TerrainUpdate } from './protocol';
import type { TerrainState } from '../terrain-state';
import { LanClientDiagnostics } from './lan-client-diagnostics';
import { applyTerrainUpdate, terrainHash } from './terrain-sync';

function savedToken() {
  try { return sessionStorage.getItem(lanResumeKey); } catch { return null; }
}

function storeToken(token?: string) {
  try {
    if (token) sessionStorage.setItem(lanResumeKey, token);
    else sessionStorage.removeItem(lanResumeKey);
  } catch { /* Reconnection remains available in the current page. */ }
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
  private renderedTick = 0;
  private restoring: boolean;
  private receivedRestoreSnapshot = false;
  private localDeadline?: number;
  private storedToken?: string;
  readonly diagnostics?: LanClientDiagnostics;
  private readonly unsubscribers: (() => void)[];

  constructor(private readonly room: Room, readonly info: MatchInfo, resumed: boolean, readonly inviteId?: string) {
    this.restoring = resumed;
    if (new URLSearchParams(location.search).get('lanDiag') === '1') {
      this.diagnostics = new LanClientDiagnostics(room.roomId);
    }
    Object.assign(room.reconnection, { enabled: resumed, minUptime: 0, minDelay: 1000, maxDelay: 1000,
      maxRetries: reconnectSeconds + 8, maxEnqueuedMessages: 0 });
    this.unsubscribers = [
      room.onMessage('snapshot', (state: BattleSnapshot) => {
        if (this.restoring) {
          this.received.length = 0;
          this.receivedRestoreSnapshot = true;
        }
        const at = performance.now();
        this.diagnostics?.snapshot(state, at, this.restoring);
        this.received.push({ state, at });
        if (this.received.length > 8) this.received.shift();
        this.room.reconnection.enabled = !state.result;
        this.saveToken(state.result ? undefined : this.room.reconnectionToken);
        this.checkTerrain();
        this.finishSync();
        this.diagnostics?.measure('snapshotHandleMs', at);
      }),
      room.onMessage('terrain', (update: TerrainUpdate) => this.updateTerrain(update)),
    ];
    room.onLeave(this.disconnect);
    room.onDrop(this.onDrop);
    room.onReconnect(this.onReconnect);
  }

  get latest() { return this.received.at(-1)?.state; }
  get disconnected() { return this.closed; }
  get paused() { return this.restoring || this.latest?.pauseMs !== undefined; }
  get pauseStatus() {
    if (this.closed || this.latest?.result || !this.paused) return;
    const received = this.received.at(-1);
    const deadline = this.restoring ? this.localDeadline :
      received && received.at + (received.state.pauseMs ?? 0);
    const seconds = Math.ceil(Math.max(0, (deadline ?? performance.now()) - performance.now()) / 1000);
    return `${this.restoring ? 'Переподключение' : 'Ожидание соперника'} · ${seconds} с`;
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
    this.storedToken = token;
    storeToken(token);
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

  private readonly disconnect = () => {
    storeToken();
    this.closed = true;
    this.events.dispatchEvent(new Event('change'));
  };

  async ready(terrain: TerrainState, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.closed) throw Error('Соединение прервано.');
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
        if (this.closed) reject(Error('Соединение прервано.'));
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
    const startedAt = this.diagnostics && performance.now();
    try {
      this.hash = applyTerrainUpdate(this.terrain, update);
      if (this.hash === update.hash) this.revision = update.revision;
      else if (update.full) throw Error('Геометрия грунта не совпадает с сервером.');
      else this.requestTerrain();
      this.finishSync();
    } catch (error) {
      console.error(error);
      this.disconnect();
      void this.room.leave();
    } finally {
      this.diagnostics?.measure(update.full ? 'terrainFullApplyMs' : 'terrainDeltaApplyMs', startedAt);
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

  drainCues(visibleSequence: number) {
    return this.received.flatMap(({ state }) => {
      const cues = state.cues.splice(0);
      if (state.sequence <= visibleSequence) return cues;
      return cues.filter((cue) => {
        if (cue.type !== 'teleport' && cue.type !== 'terrain-tool-dust') return true;
        state.cues.push(cue);
        return false;
      });
    });
  }

  dispose(preserve = false) {
    this.closed = true;
    this.room.onLeave.remove(this.disconnect);
    this.room.onDrop.remove(this.onDrop);
    this.room.onReconnect.remove(this.onReconnect);
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    if (preserve && this.latest && !this.latest.result) {
      // Page teardown closes the socket without forfeiting the reserved seat.
      return;
    }
    storeToken();
    void this.room.leave();
  }
}

export type LanEntry = { type: 'random' | 'invite' | 'resume' } | { type: 'link'; id: string; recoveryKey?: string };

export class InviteError extends Error {}

export async function joinLan(signal: AbortSignal, entry: LanEntry) {
  const invite = entry.type === 'link' ? inviteIdPattern.exec(entry.id) : null;
  if (entry.type === 'link' && !invite) throw new InviteError('Недействительная ссылка-приглашение.');
  const endpoint = new URL(location.origin);
  endpoint.port = import.meta.env.VITE_WORMIX_PORT || String(lanPort);
  const connectSignal = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
  const client = new Client(endpoint.origin, {
    fetchFn: (url, options) => fetch(url, { ...options, signal: connectSignal }),
  });
  const token = entry.type === 'resume' ? savedToken() : null;
  if (entry.type === 'resume' && !token) throw Error('Нет сохранённого боя.');
  let room: Room;
  try {
    if (entry.type === 'link') room = await client.joinById(entry.id, entry.recoveryKey ? { recoveryKey: entry.recoveryKey } : {});
    else if (entry.type === 'invite') room = await client.create(inviteRoom);
    else if (token) room = await client.reconnect(token);
    else room = await client.joinOrCreate(duelRoom);
  } catch (error) {
    // A matchmaking rejection means the server no longer accepts this token.
    if (token && error instanceof MatchMakeError &&
      (error.code === ErrorCode.MATCHMAKE_INVALID_ROOM_ID || error.code === ErrorCode.MATCHMAKE_EXPIRED)) {
      storeToken();
    }
    if (invite && error instanceof ServerError && error.code === ErrorCode.AUTH_FAILED) {
      throw new InviteError('Недействительная ссылка восстановления.');
    }
    if (invite && error instanceof MatchMakeError) {
      if (/is locked|already full|no available seat/i.test(error.message)) {
        throw new InviteError('Места в поединке уже заняты.');
      }
      if (error.code === ErrorCode.MATCHMAKE_INVALID_ROOM_ID || error.code === ErrorCode.MATCHMAKE_EXPIRED) {
        throw new InviteError(Date.now() >= Number(invite[1])
          ? 'Срок действия приглашения истёк.'
          : 'Приглашение недействительно или было отменено.');
      }
    }
    throw error;
  }
  room.reconnection.enabled = false;
  if (token) storeToken(room.reconnectionToken);
  try {
    connectSignal.throwIfAborted();
    const info = await new Promise<MatchInfo>((resolve, reject) => {
      const clear = () => {
        unsubscribe();
        room.onLeave.remove(left);
        connectSignal.removeEventListener('abort', abort);
      };
      const unsubscribe = room.onMessage('info', (data: MatchInfo) => { clear(); resolve(data); });
      const left = () => { clear(); reject(Error('Соединение прервано.')); };
      const abort = () => { clear(); reject(connectSignal.reason); };
      connectSignal.addEventListener('abort', abort, { once: true });
      room.onLeave(left);
      room.send('info');
    });
    return new LanClient(room, info, !!token, entry.type === 'invite' ? room.roomId : undefined);
  } catch (error) {
    void room.leave();
    throw error;
  }
}
