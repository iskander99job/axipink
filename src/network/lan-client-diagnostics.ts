import { LanMetrics, roundMetric } from './lan-metrics';
import type { BattleSnapshot } from './protocol';

type Projectile = BattleSnapshot['projectiles'][number];
const tickMs = 1000 / 60;

export class LanClientDiagnostics {
  private readonly metrics = new LanMetrics();
  private lastReport = performance.now();
  private receivedAt?: number;
  private previousSequence?: number;
  private previousTick?: number;
  private frameAt?: number;
  private projectileTick?: number;
  private projectileTickSince = 0;

  constructor(private readonly roomId: string) {}

  snapshot(state: BattleSnapshot, at: number, restoring: boolean) {
    if (!restoring && state.pauseMs === undefined && this.receivedAt !== undefined) {
      this.metrics.add('snapshotReceiveIntervalMs', at - this.receivedAt);
      this.metrics.add('snapshotSequenceDelta', state.sequence - (this.previousSequence ?? state.sequence));
      this.metrics.add('snapshotTickDelta', state.tick - (this.previousTick ?? state.tick));
    }
    this.receivedAt = restoring || state.pauseMs !== undefined ? undefined : at;
    this.previousSequence = state.sequence;
    this.previousTick = state.tick;
  }

  measure(name: string, start?: number) {
    if (start !== undefined) this.metrics.add(name, performance.now() - start);
  }

  frame(now: number, latest: BattleSnapshot, renderTick: number, poses: readonly Projectile[],
    from: BattleSnapshot, toById: ReadonlyMap<string, Projectile>, paused: boolean) {
    if (this.frameAt !== undefined) this.metrics.add('frameIntervalMs', now - this.frameAt);
    this.frameAt = now;
    if (poses.length && !paused && !latest.result) {
      const lead = Math.max(0, latest.tick - renderTick);
      this.metrics.add('projectileBufferLeadMs', lead * tickMs);
      this.metrics.add('projectileAtHead', Number(lead === 0));
      if (this.receivedAt !== undefined) this.metrics.add('projectileSnapshotAgeMs', Math.max(0, now - this.receivedAt));
      if (this.projectileTick !== renderTick) {
        this.projectileTick = renderTick;
        this.projectileTickSince = now;
      }
      this.metrics.add('projectileTimelineHoldMs', now - this.projectileTickSince);
      for (const pose of poses) {
        const first = from.projectiles.find(({ id }) => id === pose.id);
        const last = toById.get(pose.id);
        this.metrics.add('projectileMissingEndpoint', Number(!first || !last));
        if (first && last) {
          this.metrics.add('projectileEndpointDistance', Math.hypot(last.x - first.x, last.y - first.y));
        }
      }
    } else {
      this.projectileTick = undefined;
    }
    if (now - this.lastReport < 2000) return;
    this.lastReport = now;
    console.info('[LAN diag client]', JSON.stringify({
      at: new Date().toISOString(), room: this.roomId, tick: latest.tick, sequence: latest.sequence,
      paused, phase: latest.phase, renderTick: roundMetric(renderTick), metrics: this.metrics.drain(),
    }));
  }
}
