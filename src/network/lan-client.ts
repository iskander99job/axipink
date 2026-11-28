import { Client } from '@colyseus/sdk';
import type { Room } from '@colyseus/sdk';
import { duelRoom, lanPort, snapshotIntervalMs } from './protocol';
import type { BattleSnapshot, Control, InputCommand, MatchInfo, TerrainUpdate } from './protocol';
import type { TerrainState } from '../terrain-state';
import { applyTerrainUpdate, terrainHash } from './terrain-sync';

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
  private readonly unsubscribers: (() => void)[];

  constructor(private readonly room: Room, readonly info: MatchInfo) {
    this.unsubscribers = [
      room.onMessage('snapshot', (state: BattleSnapshot) => {
        this.received.push({ state, at: performance.now() });
        if (this.received.length > 8) this.received.shift();
        this.checkTerrain();
        this.events.dispatchEvent(new Event('change'));
      }),
      room.onMessage('terrain', (update: TerrainUpdate) => this.updateTerrain(update)),
      room.onMessage('interrupted', () => this.disconnect()),
    ];
    room.onLeave(this.disconnect);
  }

  get latest() { return this.received.at(-1)?.state; }
  get disconnected() { return this.closed; }
  get terrainIndicator() { return `Terrain r${this.revision} · ${this.hash}`; }

  private readonly disconnect = () => {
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
        if (!this.closed && !this.latest) return;
        clear();
        if (this.closed) reject(Error('Соединение прервано.'));
        else resolve();
      };
      const aborted = () => { clear(); reject(signal.reason); };
      signal.addEventListener('abort', aborted, { once: true });
      this.events.addEventListener('change', changed);
      this.room.send('ready');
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
    } catch (error) {
      console.error(error);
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
    if (this.closed || now - this.lastRequest < 1100) return;
    this.lastRequest = now;
    this.room.send('terrain-request');
  }

  send(command: Control) {
    const latest = this.latest;
    if (this.closed || !latest || latest.result) return false;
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

  dispose() {
    this.disconnect();
    this.room.onLeave.remove(this.disconnect);
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    void this.room.leave();
  }
}

export async function joinLan(signal: AbortSignal) {
  const endpoint = new URL(location.origin);
  endpoint.port = String(lanPort);
  const connectSignal = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
  const room = await new Client(endpoint.origin, {
    fetchFn: (url, options) => fetch(url, { ...options, signal: connectSignal }),
  }).joinOrCreate(duelRoom);
  room.reconnection.enabled = false;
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
    return new LanClient(room, info);
  } catch (error) {
    void room.leave();
    throw error;
  }
}
