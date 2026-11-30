// Bounded window samples. At LAN rates the limit also covers brief catch-up bursts.
export class LanMetrics {
  private readonly samples = new Map<string, { values: number[]; count: number; sum: number; max: number }>();

  add(name: string, value: number) {
    let sample = this.samples.get(name);
    if (!sample) {
      sample = { values: [], count: 0, sum: 0, max: 0 };
      this.samples.set(name, sample);
    }
    sample.count++;
    sample.sum += value;
    sample.max = Math.max(sample.max, value);
    if (sample.values.length < 1024) sample.values.push(value);
  }

  drain() {
    const result = Object.fromEntries([...this.samples].map(([name, { values, count, sum, max }]) => {
      values.sort((a, b) => a - b);
      return [name, { count, mean: roundMetric(sum / count), p95: roundMetric(values[Math.ceil(values.length * 0.95) - 1]),
        max: roundMetric(max) }];
    }));
    this.samples.clear();
    return result;
  }
}

export function roundMetric(value: number) { return Math.round(value * 100) / 100; }
