import type { MapId } from './maps';

export class BattleStartTiming {
  private readonly enabled = new URLSearchParams(location.search).get('battleTiming') === '1';
  private readonly stages: { stage: string; start: number; end?: number }[] = [];

  constructor(private readonly mode: 'mission' | 'online', private readonly mapId: MapId,
    private readonly started: number) {}

  begin(stage: string) {
    if (!this.enabled) return () => {};
    const row: (typeof this.stages)[number] = { stage, start: performance.now() };
    this.stages.push(row);
    return () => { row.end ??= performance.now(); };
  }

  async measure<T>(stage: string, work: () => Promise<T>): Promise<T> {
    const end = this.begin(stage);
    try { return await work(); } finally { end(); }
  }

  report(result: 'success' | 'cancelled' | 'error', firstFrame?: number) {
    if (!this.enabled) return;
    const now = performance.now();
    const round = (ms: number) => Math.round(ms * 10) / 10;
    console.table([{ stage: 'battle.total', start: this.started, end: firstFrame ?? now }, ...this.stages].map(row => ({
      mode: this.mode,
      map: this.mapId,
      result,
      stage: row.stage,
      startMs: round(row.start - this.started),
      durationMs: round((row.end ?? now) - row.start),
      status: row.end === undefined ? 'pending' : 'ended',
    })));
  }
}
