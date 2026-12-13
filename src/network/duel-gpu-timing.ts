import type { DuelPerformance } from './duel-performance';

interface TimerExtension {
  TIME_ELAPSED_EXT: number;
  GPU_DISJOINT_EXT: number;
}

export class DuelGpuTiming {
  private query?: WebGLQuery;
  private pending = false;
  private running = false;
  private frames = 0;
  private constructor(private readonly gl: WebGL2RenderingContext, private readonly extension: TimerExtension) {}

  static create(context: WebGLRenderingContext | WebGL2RenderingContext) {
    if (!('createQuery' in context)) return;
    const extension = context.getExtension('EXT_disjoint_timer_query_webgl2') as TimerExtension | null;
    if (extension) return new DuelGpuTiming(context, extension);
  }

  begin(stats: DuelPerformance | undefined) {
    if (!stats?.active || ++this.frames % 8 || this.gl.isContextLost()) return;
    const { gl, extension } = this;
    const previous = this.query;
    if (this.pending && previous) {
      if (gl.getParameter(extension.GPU_DISJOINT_EXT)) this.dispose();
      else if (gl.getQueryParameter(previous, gl.QUERY_RESULT_AVAILABLE)) {
        const ns = gl.getQueryParameter(previous, gl.QUERY_RESULT) as number;
        if (Number.isFinite(ns) && ns >= 0) stats.sample('Рендер GPU', ns / 1e6);
        this.pending = false;
      } else return;
    }
    if (gl.getQuery(extension.TIME_ELAPSED_EXT, gl.CURRENT_QUERY)) return;
    const query = this.query ??= gl.createQuery() ?? undefined;
    if (!query) return;
    gl.beginQuery(extension.TIME_ELAPSED_EXT, query);
    this.running = true;
  }

  end() {
    if (!this.running) return;
    this.gl.endQuery(this.extension.TIME_ELAPSED_EXT);
    this.running = false;
    this.pending = true;
  }

  dispose() {
    this.end();
    if (this.query) this.gl.deleteQuery(this.query);
    this.query = undefined;
    this.pending = false;
  }
}
