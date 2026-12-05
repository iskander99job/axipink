import { isDeepStrictEqual } from 'node:util';
import { Client } from '@colyseus/sdk';
import type { Room } from '@colyseus/sdk';
import { duelRoom } from '../../src/network/protocol';
import type { BattleSnapshot, Control, InputCommand, MatchInfo, TerrainUpdate } from '../../src/network/protocol';
import { applyTerrainUpdate, terrainHash } from '../../src/network/terrain-sync';
import { TerrainState } from '../../src/terrain-state';
import type { SolidSource } from '../../src/terrain-state';
import type { MapId } from '../../src/maps';
import type { TerrainPolygons } from '../../src/terrain-polygons';

export interface WorkloadStats {
  errors: number;
  errorKinds: Record<string, number>;
  terrainDesyncs: number;
  terrainRecoveries: number;
  snapshotDesyncs: number;
  snapshotPairsCompared: number;
  snapshotUnpaired: number;
  snapshotDifferences: SnapshotDifference[];
  completedBattles: number;
  startedBattles: number;
  burstReleases: number;
  actions: { move: number; jump: number; aim: number; charge: number; release: number };
}

interface FieldDifference {
  path: string;
  seat0: unknown;
  seat1: unknown;
}

interface SnapshotDifference {
  roomId: string;
  sequence: number;
  serverTick: [number, number];
  terrainRevision: [number, number];
  fields: FieldDifference[];
}

function differingFields(a: unknown, b: unknown, path = ''): FieldDifference[] {
  if (isDeepStrictEqual(a, b)) return [];
  if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) {
    const left = a as Record<string, unknown>;
    const right = b as Record<string, unknown>;
    return [...new Set([...Object.keys(left), ...Object.keys(right)])].flatMap((key) => {
      const field = Array.isArray(a) ? `${path}[${key}]` : path ? `${path}.${key}` : key;
      if (!Object.hasOwn(left, key) || !Object.hasOwn(right, key)) {
        const missing = { missing: true };
        return [{ path: field, seat0: Object.hasOwn(left, key) ? left[key] : missing,
          seat1: Object.hasOwn(right, key) ? right[key] : missing }];
      }
      return differingFields(left[key], right[key], field);
    });
  }
  return [{ path, seat0: a, seat1: b }];
}

export function reportError(stats: WorkloadStats, kind: string) {
  stats.errors++;
  stats.errorKinds[kind] = (stats.errorKinds[kind] ?? 0) + 1;
}

class VirtualPlayer {
  private info?: MatchInfo;
  private state?: BattleSnapshot;
  private terrain?: TerrainState;
  private revision = 0;
  private hash = '';
  private readyRequested = false;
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

  constructor(private readonly room: Room, sources: ReadonlyMap<MapId, SolidSource>, polygons: TerrainPolygons,
    private readonly stats: WorkloadStats, onSnapshot: (snapshot: BattleSnapshot, seat: number) => void) {
    room.reconnection.enabled = false;
    room.onMessage('snapshot', (snapshot: BattleSnapshot) => {
      this.state = snapshot;
      this.observedAt = performance.now();
      if (this.info) onSnapshot(snapshot, this.info.slot);
      if (snapshot.terrainRevision !== this.revision || snapshot.terrainHash !== this.hash) this.mismatch();
    });
    room.onMessage('terrain', (update: TerrainUpdate) => {
      try {
        if (!this.terrain || update.revision < this.revision) return;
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
    room.onMessage('info', (info: MatchInfo) => {
      const source = sources.get(info.mapId);
      if (!source) {
        reportError(this.stats, 'map.unknown');
        return;
      }
      this.terrain = new TerrainState(polygons, source);
      this.hash = terrainHash(this.terrain);
      this.info = info;
      if (this.readyRequested) this.ready();
    });
    room.send('info');
  }

  get result() { return this.state?.result; }
  get stalled() { return !this.result && performance.now() - this.observedAt > 5000; }
  ready() {
    this.readyRequested = true;
    if (!this.info) return;
    this.observedAt = performance.now();
    this.room.send('ready');
  }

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
  private readonly comparison = new Map<number, { seat: number; snapshot: BattleSnapshot }>();
  private readonly latestSequences = [-1, -1];
  burstAt?: number;

  constructor(private readonly endpoint: string, private readonly sources: ReadonlyMap<MapId, SolidSource>,
    private readonly polygons: TerrainPolygons, private readonly stats: WorkloadStats) {}

  async connect(signal: AbortSignal) {
    const connect = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
    const client = new Client(this.endpoint, { fetchFn: (url, options) => fetch(url, { ...options, signal: connect }) });
    const first = await openRoom(client.create(duelRoom), connect);
    this.players.push(this.player(first));
    connect.throwIfAborted();
    const second = await openRoom(client.joinById(first.roomId), connect);
    this.players.push(this.player(second));
    if (second.roomId !== first.roomId) throw Error('Виртуальные игроки подключились к разным комнатам.');
    connect.throwIfAborted();
  }

  private player(room: Room) {
    return new VirtualPlayer(room, this.sources, this.polygons, this.stats, (snapshot, seat) => {
      const { sequence } = snapshot;
      this.latestSequences[seat] = sequence;
      const previous = this.comparison.get(sequence);
      if (previous && previous.seat !== seat) {
        this.comparison.delete(sequence);
        this.stats.snapshotPairsCompared++;
        const [left, right] = seat === 0 ? [snapshot, previous.snapshot] : [previous.snapshot, snapshot];
        const fields = differingFields(left, right);
        if (fields.length) {
          const mismatch: SnapshotDifference = { roomId: room.roomId, sequence,
            serverTick: [left.tick, right.tick], terrainRevision: [left.terrainRevision, right.terrainRevision], fields };
          this.stats.snapshotDesyncs++;
          this.stats.snapshotDifferences.push(mismatch);
          console.error('Расхождение сетевого снимка', JSON.stringify(mismatch));
        }
      } else {
        this.comparison.set(sequence, { seat, snapshot });
      }
      // WebSocket preserves order for each seat. A later sequence rules out a missing peer.
      for (const [pendingSequence, entry] of this.comparison) {
        if (pendingSequence >= this.latestSequences[1 - entry.seat]) continue;
        this.comparison.delete(pendingSequence);
        this.stats.snapshotUnpaired++;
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
  async close() {
    await Promise.all(this.players.map((player) => player.close()));
    this.stats.snapshotUnpaired += this.comparison.size;
    this.comparison.clear();
  }
}
