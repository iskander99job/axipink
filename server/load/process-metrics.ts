import { createHistogram, monitorEventLoopDelay } from 'node:perf_hooks';

export function histogram() { return createHistogram({ figures: 3 }); }

export function recordMs(samples: ReturnType<typeof histogram>, ms: number) {
  samples.record(Math.max(1, Math.round(ms * 1e6)));
}

export function summarize(samples: ReturnType<typeof histogram> | ReturnType<typeof monitorEventLoopDelay>) {
  return { count: samples.count, meanMs: samples.count ? samples.mean / 1e6 : null,
    p95Ms: samples.count ? samples.percentile(95) / 1e6 : null,
    p99Ms: samples.count ? samples.percentile(99) / 1e6 : null,
    maxMs: samples.count ? samples.max / 1e6 : null };
}

export class ProcessMetrics {
  private readonly loop = monitorEventLoopDelay({ resolution: 10 });
  private readonly watch: NodeJS.Timeout;
  private started = performance.now();
  private cpu = process.cpuUsage();
  private lastCpu = this.cpu;
  private lastSample = this.started;
  private peakRss = 0;
  private peakHeap = 0;
  private peakCpu = 0;

  constructor() {
    this.loop.enable();
    this.watch = setInterval(() => this.sample(), 1000).unref();
    this.reset();
  }

  reset() {
    this.started = this.lastSample = performance.now();
    this.cpu = this.lastCpu = process.cpuUsage();
    const memory = process.memoryUsage();
    this.peakRss = memory.rss;
    this.peakHeap = memory.heapUsed;
    this.peakCpu = 0;
    this.loop.reset();
  }

  private sample() {
    const now = performance.now();
    const cpu = process.cpuUsage();
    const elapsed = now - this.lastSample;
    if (elapsed >= 250) {
      this.peakCpu = Math.max(this.peakCpu,
        (cpu.user - this.lastCpu.user + cpu.system - this.lastCpu.system) / elapsed / 10);
      this.lastCpu = cpu;
      this.lastSample = now;
    }
    const memory = process.memoryUsage();
    this.peakRss = Math.max(this.peakRss, memory.rss);
    this.peakHeap = Math.max(this.peakHeap, memory.heapUsed);
    return memory;
  }

  report() {
    const memory = this.sample();
    const elapsedMs = performance.now() - this.started;
    const cpu = process.cpuUsage(this.cpu);
    return { pid: process.pid, elapsedMs, cpuPercent: (cpu.user + cpu.system) / Math.max(1, elapsedMs) / 10,
      sampledPeakCpuPercent: this.peakCpu, memory, peakRssBytes: this.peakRss,
      peakHeapUsedBytes: this.peakHeap, eventLoop: summarize(this.loop) };
  }

  dispose() { clearInterval(this.watch); this.loop.disable(); }
}
