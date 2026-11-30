import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { getMessageBytes, Protocol } from '@colyseus/core';
import type { Redis } from 'ioredis';
import { LanMetrics, roundMetric } from '../src/network/lan-metrics';

interface RoomWindow {
  metrics: LanMetrics;
  state: () => { tick: number; sequence: number; paused: boolean; phase: string; projectiles: number };
  lastTick: number;
}

export class LanDiagnostics {
  private readonly delay = monitorEventLoopDelay({ resolution: 10 });
  private utilization = performance.eventLoopUtilization();
  private readonly rooms = new Map<string, RoomWindow>();
  private readonly wire = new LanMetrics();
  private readonly originalEncode = getMessageBytes.raw;
  private readonly timer: ReturnType<typeof setInterval>;
  private previousAt = performance.now();
  private redisPrevious?: { at: number; fields: Record<string, string> };
  private redisPending = false;

  constructor(private readonly port: number, private readonly redis?: Redis) {
    this.delay.enable();
    getMessageBytes.raw = (...args) => {
      const [protocol, type] = args;
      if (protocol !== Protocol.ROOM_DATA || (type !== 'snapshot' && type !== 'terrain')) {
        return this.originalEncode(...args);
      }
      const start = performance.now();
      const bytes = this.originalEncode(...args);
      this.wire.add(`${type}MsgpackMs`, performance.now() - start);
      this.wire.add(`${type}Bytes`, bytes.byteLength);
      return bytes;
    };
    this.timer = setInterval(() => this.report(), 2000);
    this.timer.unref();
  }

  room(id: string, state: RoomWindow['state']) {
    const metrics = new LanMetrics();
    this.rooms.set(id, { metrics, state, lastTick: 0 });
    return metrics;
  }

  remove(id: string) {
    const room = this.rooms.get(id);
    if (room) this.log({ room: id, ...room.state(), final: true, metrics: room.metrics.drain() });
    this.rooms.delete(id);
  }

  private log(fields: object) {
    console.log('[LAN diag]', JSON.stringify({ at: new Date().toISOString(), port: this.port, ...fields }));
  }

  private report() {
    const now = performance.now();
    const elapsed = (now - this.previousAt) / 1000;
    this.previousAt = now;
    const usage = performance.eventLoopUtilization(this.utilization);
    this.utilization = performance.eventLoopUtilization();
    this.log({ elapsedSeconds: roundMetric(elapsed), eventLoop: {
      utilizationPct: roundMetric(usage.utilization * 100),
      p95Ms: roundMetric(this.delay.percentile(95) / 1e6), maxMs: roundMetric(this.delay.max / 1e6),
    }, wire: this.wire.drain() });
    this.delay.reset();
    for (const [id, room] of this.rooms) {
      const state = room.state();
      this.log({ room: id, ...state, physicsHz: roundMetric((state.tick - room.lastTick) / elapsed),
        metrics: room.metrics.drain() });
      room.lastTick = state.tick;
    }
    void this.sampleRedis();
  }

  private async sampleRedis() {
    if (!this.redis || this.redisPending || this.redis.status !== 'ready') return;
    this.redisPending = true;
    const start = performance.now();
    try {
      const info = await this.redis.info('stats', 'cpu', 'commandstats');
      const at = performance.now();
      const fields = Object.fromEntries(info.split(/\r?\n/).filter((line) => line.includes(':')).map((line) => {
        const separator = line.indexOf(':');
        return [line.slice(0, separator), line.slice(separator + 1)];
      }));
      const previous = this.redisPrevious;
      this.redisPrevious = { at, fields };
      if (!previous) return;
      const elapsed = (at - previous.at) / 1000;
      const delta = (key: string) => Math.max(0, Number(fields[key] ?? 0) - Number(previous.fields[key] ?? 0));
      const commands = Object.entries(fields).filter(([key]) => key.startsWith('cmdstat_')).flatMap(([key, value]) => {
        const calls = (text: string) => Number(/^calls=(\d+)/.exec(text)?.[1] ?? 0);
        const count = calls(value) - calls(previous.fields[key] ?? '');
        return count > 0 ? [{ command: key.slice(8), perSecond: roundMetric(count / elapsed) }] : [];
      }).sort((a, b) => b.perSecond - a.perSecond);
      this.log({ redis: { infoRttMs: roundMetric(at - start), opsPerSecond: roundMetric(delta('total_commands_processed') / elapsed),
        cpuPctOfCore: roundMetric(100 * (delta('used_cpu_sys') + delta('used_cpu_user')) / elapsed), commands } });
    } catch (error) {
      if (this.redis.status === 'ready') this.log({ redisError: (error as Error).message });
    } finally {
      this.redisPending = false;
    }
  }

  close() {
    clearInterval(this.timer);
    this.delay.disable();
    getMessageBytes.raw = this.originalEncode;
  }
}
