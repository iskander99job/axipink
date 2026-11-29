import { Client } from '@colyseus/sdk';
import type { Room } from '@colyseus/sdk';
import { duelRoom } from '../../src/network/protocol';
import type { BattleSnapshot, Control, InputCommand, MatchInfo, TerrainUpdate } from '../../src/network/protocol';
import { applyTerrainUpdate, terrainHash } from '../../src/network/terrain-sync';
import { TerrainState } from '../../src/terrain-state';
import type { SolidSource } from '../../src/terrain-state';
import type { TerrainPolygons } from '../../src/terrain-polygons';

export interface WorkloadStats {
  errors: number;
  errorKinds: Record<string, number>;
  terrainDesyncs: number;
  terrainRecoveries: number;
  snapshotDesyncs: number;
  completedBattles: number;
  startedBattles: number;
  burstReleases: number;
  actions: { move: number; jump: number; aim: number; charge: number; release: number };
}

export function reportError(stats: WorkloadStats, kind: string) {
  stats.errors++;
  stats.errorKinds[kind] = (stats.errorKinds[kind] ?? 0) + 1;
}

class VirtualPlayer {
  private info?: MatchInfo;
  private state?: BattleSnapshot;
  private readonly terrain;
  private revision = 0;
  private hash: string;
  private desynced = false;
  private nextSync = 0;
  private turn = -1;
  private turnStart = 0;
  private charged = false;
  private released = false;
  private jumped = false;
  private closing = false;
  private readonly phaseOffset = Math.floor(Math.random() * 18);
  private observedAt = performance.now();
  closed = false;

  constructor(private readonly room: Room, source: SolidSource, polygons: TerrainPolygons,
    private readonly stats: WorkloadStats, onSnapshot: (snapshot: BattleSnapshot, seat: number) => void) {
    room.reconnection.enabled = false;
    this.terrain = new TerrainState(polygons, source);
    this.hash = terrainHash(this.terrain);
    room.onMessage('snapshot', (snapshot: BattleSnapshot) => {
      this.state = snapshot;
      this.observedAt = performance.now();
      if (this.info) onSnapshot(snapshot, this.info.slot);
      if (snapshot.terrainRevision !== this.revision || snapshot.terrainHash !== this.hash) this.mismatch();
    });
    room.onMessage('terrain', (update: TerrainUpdate) => {
      try {
        if (update.revision < this.revision) return;
        if (!update.full && update.revision !== this.revision + 1) { this.mismatch(); return; }
        this.hash = applyTerrainUpdate(this.terrain, update);
        if (this.hash !== update.hash) { this.mismatch(); return; }
        this.revision = update.revision;
        if (this.desynced) {
          this.stats.terrainRecoveries++;
          this.desynced = false;
        }
      } catch {
        reportError(this.stats, 'terrain.apply');
        this.mismatch();
      }
    });
    room.onError(() => { if (!this.closing) reportError(this.stats, 'room.error'); });
    room.onLeave(() => {
      if (!this.closing) reportError(this.stats, 'room.left');
      this.closed = true;
    });
    room.onMessage('info', (info: MatchInfo) => { this.info = info; });
    room.send('info');
  }

  get result() { return this.state?.result; }
  get stalled() { return !this.result && performance.now() - this.observedAt > 5000; }
  ready() { this.observedAt = performance.now(); this.room.send('ready'); }

  private mismatch() {
    if (!this.desynced) this.stats.terrainDesyncs++;
    this.desynced = true;
    this.requestTerrain();
  }

  private requestTerrain() {
    const now = performance.now();
    if (!this.room.connection.isOpen || now < this.nextSync) return;
    this.nextSync = now + 1100;
    this.room.send('terrain-request');
  }

  private send(control: Control) {
    if (!this.info || !this.state || !this.room.connection.isOpen) return;
    const input: InputCommand = { ...control, turn: this.state.turn,
      characterId: this.info.fighters[this.info.slot].id };
    this.room.send('input', input);
    if (control.type in this.stats.actions) this.stats.actions[control.type as keyof WorkloadStats['actions']]++;
    if (control.type === 'move' && control.jump) this.stats.actions.jump++;
  }

  drive(now: number, burstAt?: number) {
    if (this.desynced) this.requestTerrain();
    const state = this.state;
    const slot = this.info?.slot;
    if (!state || slot === undefined || state.pauseMs !== undefined || state.result || state.activeSlot !== slot) return;
    if (this.turn !== state.turn) {
      this.turn = state.turn;
      this.turnStart = state.tick;
      this.charged = this.released = this.jumped = false;
    }

    if (burstAt !== undefined && state.turn === 1 && !this.released) {
      if (!state.canAim) return;
      const angle = -Math.PI / 2;
      if (!this.charged && now >= burstAt - 450) {
        this.send({ type: 'aim', angle });
        this.send({ type: 'charge' });
        this.charged = true;
      }
      if (this.charged && now >= burstAt) {
        this.send({ type: 'release', angle });
        this.released = true;
        this.stats.burstReleases++;
      }
      return;
    }

    const age = state.tick - this.turnStart;
    if (state.canMove) {
      const walk = state.phase === 'RETREAT' ? age % 70 < 9 : age < 14 + this.phaseOffset;
      const direction = walk ? state.fighters[slot].facing as -1 | 1 : 0;
      const jump = !this.jumped && age >= 9 && state.fighters[slot].grounded
        ? (state.turn % 3 === 0 ? 'backflip' : 'jump') : undefined;
      this.jumped ||= jump !== undefined;
      this.send({ type: 'move', direction, jump });
    }
    if (!state.canAim || this.released || age < 35 + this.phaseOffset) return;
    const angle = (state.turn % 3 === 1 ? -55 : -20) * Math.PI / 180;
    if (!this.charged) {
      this.send({ type: 'aim', angle });
      this.send({ type: 'charge' });
      this.charged = true;
    } else if (state.power >= 0.4 + this.phaseOffset / 60) {
      this.send({ type: 'release', angle });
      this.released = true;
    }
  }

  async close() {
    this.closing = true;
    if (!this.closed) await this.room.leave();
  }
}

async function openRoom(join: Promise<Room>, signal: AbortSignal) {
  let abort: () => void = () => {};
  try {
    return await Promise.race([join, new Promise<Room>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    })]);
  } catch (error) {
    // The SDK may finish the WebSocket handshake after the HTTP request aborts.
    if (signal.aborted) void join.then((room) => room.leave()).catch(() => {});
    throw error;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export class VirtualDuel {
  private readonly players: VirtualPlayer[] = [];
  private readonly comparison = new Map<number, { seat: number; state: string }>();
  burstAt?: number;

  constructor(private readonly endpoint: string, private readonly source: SolidSource,
    private readonly polygons: TerrainPolygons, private readonly stats: WorkloadStats) {}

  async connect(signal: AbortSignal) {
    const connect = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
    const client = new Client(this.endpoint, { fetchFn: (url, options) => fetch(url, { ...options, signal: connect }) });
    const first = await openRoom(client.create(duelRoom), connect);
    this.players.push(this.player(first));
    connect.throwIfAborted();
    const second = await openRoom(client.joinById(first.roomId), connect);
    this.players.push(this.player(second));
    connect.throwIfAborted();
  }

  private player(room: Room) {
    return new VirtualPlayer(room, this.source, this.polygons, this.stats, (snapshot, seat) => {
      // Cues are consumed locally. Pause deadlines are relative to the send time.
      const { cues: _cues, pauseMs: _pause, ...state } = snapshot;
      const data = JSON.stringify(state);
      const previous = this.comparison.get(snapshot.tick);
      if (previous && previous.seat !== seat) {
        if (previous.state !== data) this.stats.snapshotDesyncs++;
        this.comparison.delete(snapshot.tick);
      } else {
        this.comparison.set(snapshot.tick, { seat, state: data });
        if (this.comparison.size > 8) this.comparison.delete(this.comparison.keys().next().value!);
      }
    });
  }

  start(burstAt?: number) {
    this.stats.startedBattles++;
    this.burstAt = burstAt;
    this.players.forEach((player) => player.ready());
  }

  get finished() { return this.players.some((player) => player.result); }
  get failed() { return this.players.some((player) => player.closed || player.stalled); }
  drive(now: number) { this.players.forEach((player) => player.drive(now, this.burstAt)); }
  async close() { await Promise.all(this.players.map((player) => player.close())); }
}
