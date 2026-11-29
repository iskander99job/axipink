import type { Server } from 'node:http';
import type { Socket } from 'node:net';
import { TerrainState } from '../../src/terrain-state';
import type { SolidSource, TerrainCut } from '../../src/terrain-state';
import type { TerrainPolygons } from '../../src/terrain-polygons';
import { histogram, ProcessMetrics, recordMs, summarize } from './process-metrics';

export class ServerMetrics {
  private readonly process = new ProcessMetrics();
  private readonly sockets = new Set<Socket>();
  private readonly steps = histogram();
  private readonly terrain = histogram();
  private readonly running = new Map<string, number>();
  private readonly live = new Set<string>();
  private closedBytes = { in: 0, out: 0 };
  private initialBytes = { in: 0, out: 0 };
  private recentBlasts: { room: string; at: number }[] = [];
  private peakBlastRooms = 0;
  private samples: { atMs: number; rooms: number }[] = [];
  private windowStart = performance.now();
  private roomMs = 0;
  private destroyed = 0;
  private cuts = 0;
  private explosions = 0;
  private errors = 0;
  private shots = 0;
  private turns = 0;
  private readonly origins = new Set<string>();

  constructor(server: Server) {
    server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.once('close', () => {
        this.closedBytes.in += socket.bytesRead;
        this.closedBytes.out += socket.bytesWritten;
        this.sockets.delete(socket);
      });
    });
  }

  created(id: string) { this.live.add(id); }
  disposed(id: string) {
    this.stop(id);
    this.live.delete(id);
    this.destroyed++;
  }
  start(id: string) {
    if (!this.running.has(id)) this.running.set(id, performance.now());
  }
  stop(id: string) {
    const room = this.running.get(id);
    if (room === undefined) return;
    this.roomMs += performance.now() - room;
    this.running.delete(id);
  }
  step(ms: number) { recordMs(this.steps, ms); }
  recordCut(ms: number, changed: boolean) {
    recordMs(this.terrain, ms);
    if (changed) this.cuts++;
  }
  shot() { this.shots++; }
  turn() { this.turns++; }

  explosion(room: string) {
    this.explosions++;
    const at = performance.now();
    this.recentBlasts = this.recentBlasts.filter((blast) => at - blast.at <= 100);
    this.recentBlasts.push({ room, at });
    this.peakBlastRooms = Math.max(this.peakBlastRooms, new Set(this.recentBlasts.map((blast) => blast.room)).size);
  }
  error(origin: string) { this.errors++; this.origins.add(origin); }
  observe() { this.samples.push({ atMs: performance.now() - this.windowStart, rooms: this.running.size }); }

  private bytes() {
    const bytes = { ...this.closedBytes };
    for (const socket of this.sockets) {
      bytes.in += socket.bytesRead;
      bytes.out += socket.bytesWritten;
    }
    return bytes;
  }

  reset() {
    this.process.reset();
    this.windowStart = performance.now();
    this.initialBytes = this.bytes();
    this.steps.reset();
    this.terrain.reset();
    this.roomMs = this.destroyed = this.cuts = this.explosions = this.errors = this.peakBlastRooms = this.shots = this.turns = 0;
    this.samples = [];
    this.recentBlasts = [];
    this.origins.clear();
    for (const id of this.running.keys()) this.running.set(id, this.windowStart);
  }

  report() {
    const now = performance.now();
    const roomMs = this.roomMs + [...this.running.values()].reduce((sum, room) => sum + now - room, 0);
    const bytes = this.bytes();
    return { process: this.process.report(), step: summarize(this.steps),
      simulationHz: roomMs > 0 ? this.steps.count * 1000 / roomMs : null,
      terrain: { ...summarize(this.terrain), changedCuts: this.cuts, explosions: this.explosions,
        peakRoomsWithExplosionIn100Ms: this.peakBlastRooms },
      traffic: { inBytes: bytes.in - this.initialBytes.in, outBytes: bytes.out - this.initialBytes.out },
      shots: this.shots, turns: this.turns, errors: this.errors, errorOrigins: [...this.origins], liveRooms: this.live.size,
      activeRooms: this.running.size, disposedRooms: this.destroyed, roomSamples: this.samples };
  }
}

export class TimedTerrain extends TerrainState {
  constructor(polygons: TerrainPolygons, source: SolidSource, private readonly metrics: ServerMetrics) {
    super(polygons, source);
  }

  override cutCircles(circles: readonly TerrainCut[]) {
    const start = performance.now();
    let changed = 0;
    try {
      changed = super.cutCircles(circles);
      return changed;
    } catch (error) {
      this.metrics.error('terrain.cut');
      throw error;
    } finally {
      this.metrics.recordCut(performance.now() - start, changed > 0);
    }
  }
}

export type ServerReport = ReturnType<ServerMetrics['report']>;
export type MetricCommand = 'reset' | 'sample' | 'report' | 'shutdown';
export type MetricReply = { id: number; report: ServerReport } | { port: number };
