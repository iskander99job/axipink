import type { TerrainUpdateMetrics } from './terrain-sync';

const componentNames = [
  'Prediction', 'Reconciliation / replay', 'Сцена', 'Снимки (после декодирования SDK)', 'HUD',
  'Эффекты', 'Вода', 'Рендер CPU', 'Рендер GPU', 'Грунт, целиком', 'Коллайдеры',
] as const;
export type Component = typeof componentNames[number];
const componentIndex = Object.fromEntries(componentNames.map((name, index) => [name, index])) as Record<Component, number>;
export type PredictionMode = 0 | 1 | 2 | 3;
const modeNames = ['Свой ход, покой', 'Свой ход, движение', 'Свой ход, воздух', 'Ход противника'];
const plannedStops = new Set([
  'Turn / phase', 'Battle ended', 'Pause', 'Hidden', 'Disposed', 'Terrain', 'Terrain changed',
  'Fall', 'Phase landing', 'Phase impact', 'Input session', 'Unsupported',
]);
const fallbackReasons = [
  'Connection', 'Stale snapshot', 'Input history', 'Invalid snapshot', 'Physics error', 'Command limit',
  'Snapshot gap', 'Frame backlog', 'Replay limit', 'ACK delayed', 'No usable snapshot', 'Phase trajectory',
  'Phase continuation limit', 'Прочее',
];

function number(value: number, digits = 2) { return Number.isFinite(value) ? value.toFixed(digits) : '—'; }
function rate(count: number, ms: number) { return ms > 0 ? count * 1000 / ms : NaN; }

class Totals {
  count = 0;
  sum = 0;
  max = -Infinity;
  add(value: number) {
    this.count++;
    this.sum += value;
    if (value > this.max) this.max = value;
  }
  get average() { return this.count ? this.sum / this.count : NaN; }
  describe() { return `${number(this.average)} / ${number(this.max)}`; }
}

class Histogram extends Totals {
  private readonly counts = new Uint32Array(2048);
  constructor(private readonly resolution: number, private readonly sums?: Float64Array) { super(); }
  override add(value: number) {
    super.add(value);
    const bin = Math.min(this.counts.length - 1, Math.floor(value * this.resolution));
    this.counts[bin]++;
    if (this.sums) this.sums[bin] += value;
  }
  private binAtRank(rank: number) {
    for (let i = 0; i < this.counts.length; i++) {
      rank -= this.counts[i];
      if (rank <= 0) return i;
    }
    return this.counts.length - 1;
  }
  percentile(fraction: number) {
    if (!this.count) return '—';
    const upper = this.binAtRank(fraction === .5 ? Math.floor(this.count / 2) + 1 : Math.ceil(this.count * fraction));
    const lower = fraction === .5 ? this.binAtRank(Math.ceil(this.count / 2)) : upper;
    if (upper === this.counts.length - 1) return `≥${number((lower + upper) / (2 * this.resolution))}`;
    return number(Math.min(this.max, ((lower + upper) / 2 + 0.5) / this.resolution));
  }
  slowestOnePercent() {
    if (!this.count || !this.sums) return NaN;
    const count = Math.ceil(this.count / 100);
    let remaining = count;
    let sum = 0;
    for (let i = this.counts.length - 1; i >= 0 && remaining; i--) {
      const inBin = this.counts[i];
      if (!inBin) continue;
      const take = Math.min(remaining, inBin);
      sum += take === inBin ? this.sums[i] : this.sums[i] * take / inBin;
      remaining -= take;
    }
    return 1000 * count / sum;
  }
}

class FramePeaks extends Totals {
  private readonly starts = new Float64Array(64);
  private readonly peaks = new Float64Array(64);
  private head = 0;
  private length = 0;
  overflow = 0;

  open(at: number) {
    if (this.length === this.starts.length) {
      this.overflow++;
      this.closeFirst();
    }
    const index = (this.head + this.length++) % this.starts.length;
    this.starts[index] = at;
    this.peaks[index] = 0;
  }

  update(now: number, previous: number, frameMs: number) {
    for (let i = 0; i < this.length; i++) {
      const index = (this.head + i) % this.starts.length;
      const start = this.starts[index];
      if (now >= start && previous < start + 500) this.peaks[index] = Math.max(this.peaks[index], frameMs);
    }
    while (this.length && now >= this.starts[this.head] + 500) this.closeFirst();
  }

  close() { while (this.length) this.closeFirst(); }

  private closeFirst() {
    if (this.peaks[this.head] > 0) this.add(this.peaks[this.head]);
    this.head = (this.head + 1) % this.starts.length;
    this.length--;
  }
}

class PredictionTotals {
  time = 0;
  frames = 0;
  normal = 0;
  replay = 0;
  maxSteps = 0;
  readonly replayDepth = new Totals();
  readonly correction = new Totals();
  smoothed = 0;
  snapped = 0;
  recoveries = 0;
  readonly fallbacks = new Uint32Array(fallbackReasons.length);

  describe() {
    const reasons = fallbackReasons.flatMap((reason, i) => this.fallbacks[i] ? [`${reason}=${this.fallbacks[i]}`] : []);
    return [
      `Кадры ${this.frames}, время кадров ${number(this.time / 1000)} с, обычные шаги ${this.normal}, replay ${this.replay}, шагов/с ${number(rate(this.normal + this.replay, this.time))}, макс./кадр ${this.maxSteps}`,
      `Reconciliation ${this.replayDepth.count}, глубина replay сред./макс. ${this.replayDepth.describe()}, коррекции ${this.correction.count}, величина сред./макс. ${this.correction.describe()}`,
      `Сглажено ${this.smoothed}, мгновенно ${this.snapped}, восстановлений ${this.recoveries}, аварийных отключений ${this.fallbacks.reduce((sum, count) => sum + count, 0)} (${reasons.join(', ') || '—'})`,
    ];
  }
}

export class DuelPerformance {
  armed = false;
  active = false;
  bufferExhausted = false;
  gpuAvailable = false;
  private activeSince = 0;
  private activeMs = 0;
  private lastFrame?: number;
  private frameDelta = 0;
  private frameCount = 0;
  private readonly frames = new Histogram(4, new Float64Array(2048));
  private readonly longFrames = new Uint32Array(4);
  private secondEnd = 0;
  private secondFrames = 0;
  private minFps = Infinity;
  private hiddenAt?: number;
  private foregroundAt?: number;
  private readonly background = new Totals();
  private readonly foregroundFrame = new Totals();
  private readonly components = componentNames.map(() => new Histogram(8));
  private readonly prediction = new PredictionTotals();
  private readonly modes = modeNames.map(() => new PredictionTotals());
  private mode: PredictionMode = 0;
  private frameSteps = 0;
  private queryWarmups = 0;
  private replayBase = 0;
  private recoverOnSeed = false;
  private readonly rtt = new Histogram(1);
  private readonly rttJitter = new Totals();
  private lastRtt?: number;
  private lastSnapshot?: number;
  private snapshotsPerFrame = 0;
  private maxSnapshots = 0;
  private readonly snapshotGap = new Totals();
  private readonly longGaps = new Uint32Array(3);
  private readonly pending = new Totals();
  private maxPending = 0;
  private readonly terrainPeaks = new FramePeaks();
  private readonly explosionPeaks = new FramePeaks();
  private explosions = 0;
  private readonly terrain = {
    decode: new Totals(), hash: new Totals(), geometry: new Totals(), colliders: new Totals(),
    changed: new Totals(), rebuilt: new Totals(),
  };
  private readonly terrainSample: TerrainUpdateMetrics = {
    decodeMs: 0, hashMs: 0, changed: 0, rebuilt: 0, geometryMs: 0, colliderMs: 0,
  };
  private terrainInProgress = false;
  private opponentTurn = -1;
  private opponentSlot = -1;
  private opponentVisible = false;
  private opponentX = 0;
  private opponentY = 0;
  private opponentPose = 0;
  private opponentFacing = 0;
  private opponentAngle?: number;
  private poseChanges = 0;
  private poseTime = 0;
  private aimFrames = 0;
  private angleChanges = 0;
  private aimTime = 0;
  private aimStillMs = 0;
  private longestAimStillMs = 0;
  private weaponDryFrames = 0;
  private weaponDryMs = 0;
  private maxPositionDelta = 0;
  private maxAngleDelta = 0;
  private stationaryMovingFrames = 0;
  private dryFrames = false;
  private dryPeriods = 0;
  private dryMs = 0;
  private viewport = '';
  private readonly browser: string;

  constructor(private readonly map: string, private readonly backend: string) {
    const ua = navigator.userAgent;
    const engine = ua.match(/\b(Chrome|Chromium|Firefox|Version)\/(\d+)/);
    const webview = /; wv\)/i.test(ua) || (/Android/i.test(ua) && /\bVersion\/4\.0\b/.test(ua));
    const platform = /Android/i.test(ua) ? 'Android' : /iPhone|iPad/i.test(ua) ? 'iOS' :
      /Windows/i.test(ua) ? 'Windows' : /Macintosh/i.test(ua) ? 'macOS' : /Linux/i.test(ua) ? 'Linux' : 'другая ОС';
    const engineName = engine?.[1] === 'Version' ? 'WebKit' : engine?.[1] ?? 'движок не определён';
    this.browser = `${platform}, ${webview ? 'WebView' : 'браузер / оболочка'}, ${engineName} ${engine?.[2] ?? ''}`.trim();
  }

  resize(width: number, height: number, bufferWidth: number, bufferHeight: number, resolution: number) {
    this.viewport = `${width}×${height}; буфер ${bufferWidth}×${bufferHeight}; DPR буфера ${resolution}; DPR устройства ${window.devicePixelRatio}`;
  }

  setActive(now: number, running: boolean) {
    const active = this.armed && running;
    if (active === this.active) return;
    if (this.active) this.activeMs += now - this.activeSince;
    this.active = active;
    this.activeSince = now;
    this.lastFrame = this.lastSnapshot = this.lastRtt = undefined;
    this.frameDelta = 0;
    this.snapshotsPerFrame = this.secondFrames = 0;
    this.secondEnd = 0;
    this.opponentVisible = this.dryFrames = false;
    this.recoverOnSeed = false;
    this.opponentAngle = undefined;
    this.aimStillMs = 0;
    this.bufferExhausted = false;
    this.terrainPeaks.close();
    this.explosionPeaks.close();
  }

  visibility(now: number, hidden: boolean) {
    if (!this.armed) return;
    if (hidden) {
      this.hiddenAt = now;
      this.foregroundAt = undefined;
      this.setActive(now, false);
    } else if (this.hiddenAt !== undefined) {
      this.background.add(now - this.hiddenAt);
      this.hiddenAt = undefined;
      this.foregroundAt = now;
    }
  }

  frame(now: number, mode: PredictionMode, pending: number) {
    if (this.foregroundAt !== undefined) {
      this.foregroundFrame.add(now - this.foregroundAt);
      this.foregroundAt = undefined;
    }
    if (!this.active) return;
    this.mode = mode;
    this.frameSteps = 0;
    this.frameCount++;
    this.prediction.frames++;
    this.modes[mode].frames++;
    this.maxSnapshots = Math.max(this.maxSnapshots, this.snapshotsPerFrame);
    this.snapshotsPerFrame = 0;
    this.pending.add(pending);
    this.recordPending(pending);
    if (!this.secondEnd) this.secondEnd = now + 1000;
    if (now >= this.secondEnd) {
      const windows = 1 + Math.floor((now - this.secondEnd) / 1000);
      this.minFps = Math.min(this.minFps, windows === 1 ? this.secondFrames : 0);
      this.secondEnd += windows * 1000;
      this.secondFrames = 0;
    }
    this.secondFrames++;
    const previous = this.lastFrame;
    this.lastFrame = now;
    if (previous === undefined || now <= previous) return;
    const ms = now - previous;
    this.frameDelta = ms;
    this.frames.add(ms);
    this.prediction.time += ms;
    this.modes[mode].time += ms;
    if (ms > 33) this.longFrames[0]++;
    if (ms > 50) this.longFrames[1]++;
    if (ms > 100) this.longFrames[2]++;
    if (ms > 200) this.longFrames[3]++;
    this.terrainPeaks.update(now, previous, ms);
    this.explosionPeaks.update(now, previous, ms);
  }

  start() { return this.active ? performance.now() : undefined; }
  end(component: Component, start: number | undefined) {
    if (start !== undefined) this.sample(component, performance.now() - start);
  }
  sample(component: Component, ms: number) { this.components[componentIndex[component]].add(ms); }

  recordPending(count: number) {
    if (this.active && count > this.maxPending) this.maxPending = count;
  }

  snapshot(at: number) {
    if (!this.active) return;
    this.snapshotsPerFrame++;
    if (this.lastSnapshot !== undefined) {
      const gap = at - this.lastSnapshot;
      this.snapshotGap.add(gap);
      if (gap > 100) this.longGaps[0]++;
      if (gap > 200) this.longGaps[1]++;
      if (gap > 350) this.longGaps[2]++;
    }
    this.lastSnapshot = at;
  }

  roundTrip(ms: number) {
    if (!this.active) return;
    this.rtt.add(ms);
    if (this.lastRtt !== undefined) this.rttJitter.add(Math.abs(ms - this.lastRtt));
    this.lastRtt = ms;
  }

  queryWarmup() {
    if (this.active) {
      this.queryWarmups++;
      this.countFrameStep();
    }
  }

  changeTurn() { this.recoverOnSeed = false; }

  physicsStep(replay: boolean) {
    if (!this.active) return;
    this.countFrameStep();
    const mode = this.modes[this.mode];
    if (replay) {
      this.prediction.replay++;
      mode.replay++;
    } else {
      this.prediction.normal++;
      mode.normal++;
    }
  }

  private countFrameStep() {
    this.frameSteps++;
    const mode = this.modes[this.mode];
    this.prediction.maxSteps = Math.max(this.prediction.maxSteps, this.frameSteps);
    mode.maxSteps = Math.max(mode.maxSteps, this.frameSteps);
  }

  startReplay() {
    this.replayBase = this.prediction.replay;
    return this.start();
  }

  endReplay(start: number | undefined, usable: boolean, recovered: boolean) {
    if (start === undefined) return;
    this.end('Reconciliation / replay', start);
    const depth = this.prediction.replay - this.replayBase;
    this.prediction.replayDepth.add(depth);
    const mode = this.modes[this.mode];
    mode.replayDepth.add(depth);
    if (usable && (recovered || this.recoverOnSeed)) {
      this.recovered();
      this.recoverOnSeed = false;
    }
  }

  correction(dx: number, dy: number, result: 'ignored' | 'smoothed' | 'snap') {
    if (!this.active) return;
    const magnitude = Math.hypot(dx, dy);
    if (!magnitude) return;
    const mode = this.modes[this.mode];
    this.prediction.correction.add(magnitude);
    mode.correction.add(magnitude);
    if (result === 'snap') {
      this.prediction.snapped++;
      mode.snapped++;
    }
  }

  smoothed() {
    if (!this.active) return;
    this.prediction.smoothed++;
    this.modes[this.mode].smoothed++;
  }

  rejectedSmoothing() {
    if (!this.active) return;
    this.prediction.snapped++;
    this.modes[this.mode].snapped++;
  }

  recovered() {
    if (!this.active) return;
    this.prediction.recoveries++;
    this.modes[this.mode].recoveries++;
  }

  fallback(reason: string) {
    if (!this.active || plannedStops.has(reason)) return;
    const index = fallbackReasons.indexOf(reason);
    const bucket = index < 0 ? fallbackReasons.length - 1 : index;
    this.prediction.fallbacks[bucket]++;
    this.modes[this.mode].fallbacks[bucket]++;
    this.recoverOnSeed = true;
  }

  beginTerrain() {
    if (!this.active) return;
    const sample = this.terrainSample;
    sample.decodeMs = sample.hashMs = sample.changed = sample.rebuilt = sample.geometryMs = sample.colliderMs = 0;
    this.terrainInProgress = true;
    return sample;
  }

  get terrainMetrics() { return this.terrainInProgress ? this.terrainSample : undefined; }

  finishTerrain(at: number, completed: boolean) {
    this.terrainInProgress = false;
    this.end('Грунт, целиком', at);
    if (!completed) return;
    const sample = this.terrainSample;
    this.terrain.decode.add(sample.decodeMs);
    this.terrain.hash.add(sample.hashMs);
    this.terrain.geometry.add(sample.geometryMs);
    this.terrain.colliders.add(sample.colliderMs);
    this.terrain.changed.add(sample.changed);
    this.terrain.rebuilt.add(sample.rebuilt);
    if (sample.changed) this.terrainPeaks.open(at);
  }

  explosion(now: number) {
    if (!this.active) return;
    this.explosions++;
    this.explosionPeaks.open(now);
  }

  opponent(turn: number, slot: number, visible: boolean, x: number, y: number,
    pose: number, moving: boolean, facing: number, angle: number | undefined, confirmedAimTurn: boolean) {
    if (!this.active) return;
    const dt = this.frameDelta;
    const same = visible && this.opponentVisible && this.opponentTurn === turn && this.opponentSlot === slot;
    if (same) {
      const distance = Math.hypot(x - this.opponentX, y - this.opponentY);
      this.poseTime += dt;
      if (distance > 0 || pose !== this.opponentPose) this.poseChanges++;
      if (distance === 0 && moving) this.stationaryMovingFrames++;
      if (distance > this.maxPositionDelta) this.maxPositionDelta = distance;
      if (this.dryFrames) this.dryMs += dt;
      if (this.bufferExhausted && !this.dryFrames) this.dryPeriods++;
    }
    this.dryFrames = same && this.bufferExhausted;
    if (!same || facing !== this.opponentFacing || angle === undefined || this.opponentAngle === undefined) {
      this.aimStillMs = 0;
    } else if (this.bufferExhausted) {
      this.weaponDryFrames++;
      this.weaponDryMs += dt;
      this.aimStillMs = 0;
    } else if (confirmedAimTurn) {
      const diff = angle - this.opponentAngle;
      const change = Math.abs(Math.atan2(Math.sin(diff), Math.cos(diff)));
      this.aimFrames++;
      this.aimTime += dt;
      if (change > 1e-6) {
        this.angleChanges++;
        this.aimStillMs = 0;
      } else {
        this.aimStillMs += dt;
        this.longestAimStillMs = Math.max(this.longestAimStillMs, this.aimStillMs);
      }
      this.maxAngleDelta = Math.max(this.maxAngleDelta, change);
    } else {
      this.aimStillMs = 0;
    }
    this.opponentTurn = turn;
    this.opponentSlot = slot;
    this.opponentVisible = visible;
    this.opponentX = x;
    this.opponentY = y;
    this.opponentPose = pose;
    this.opponentFacing = facing;
    this.opponentAngle = angle;
  }

  report() {
    this.terrainPeaks.close();
    this.explosionPeaks.close();
    const componentLines = componentNames.map((name, i) => {
      const histogram = this.components[i];
      return `${name} — ${histogram.count} · ${number(histogram.average)} / ${histogram.percentile(.95)} / ${number(histogram.max)}`;
    });
    return [
      'Creator Duel · диагностика производительности',
      `Сборка ${import.meta.env.VITE_CLIENT_BUILD} · карта ${this.map} · ${this.backend}`,
      `Экран ${this.viewport} · ${this.browser}`,
      '',
      `Активная длительность ${number(this.activeMs / 1000)} с · кадров ${this.frameCount}`,
      `Средний FPS ${number(rate(this.frames.count, this.frames.sum))} · минимум за полную секунду ${number(this.minFps, 0)} · 1% Low FPS ≈ ${number(this.frames.slowestOnePercent())}`,
      `Кадр, мс · сред. ${number(this.frames.average)} · P95 ≈ ${this.frames.percentile(.95)} · P99 ≈ ${this.frames.percentile(.99)} · макс. ${number(this.frames.max)}`,
      `Кадры >33 / 50 / 100 / 200 мс · ${this.longFrames.join(' / ')}`,
      `Фон · возвратов ${this.background.count}, время в фоне сред./макс. ${this.background.describe()} мс, до первого кадра сред./макс. ${this.foregroundFrame.describe()} мс`,
      '',
      'Компоненты · замеров · среднее / P95 (прибл.) / максимум, мс',
      ...componentLines,
      `Асинхронный GPU-таймер · ${this.gpuAvailable ? 'доступен' : 'недоступен'}`,
      '',
      'Prediction · всего',
      ...this.prediction.describe(),
      `Дополнительные шаги обновления запросов Rapier ${this.queryWarmups}`,
      ...this.modes.flatMap((mode, i) => [modeNames[i], ...mode.describe()]),
      '',
      `RTT, мс · замеров ${this.rtt.count} · среднее ${number(this.rtt.average)} · медиана ≈ ${this.rtt.percentile(.5)} · P95 ≈ ${this.rtt.percentile(.95)} · макс. ${number(this.rtt.max)} · модуль изменения сред./макс. ${this.rttJitter.describe()}`,
      `Снимки · интервал сред./макс. ${this.snapshotGap.describe()} мс · >100 / 200 / 350 мс: ${this.longGaps.join(' / ')} · макс. между кадрами ${this.maxSnapshots}`,
      `Неподтверждённые команды · сред. по кадрам / макс. ${number(this.pending.average)} / ${this.maxPending}`,
      '',
      `Соперник · обновления позы ${number(rate(this.poseChanges, this.poseTime))}/с · исчерпаний буфера ${this.dryPeriods}, суммарно ${number(this.dryMs)} мс`,
      `Кадры без сдвига при движении ${this.stationaryMovingFrames} · макс. сдвиг ${number(this.maxPositionDelta)} ед. карты`,
      `Оружие · обновления угла при повороте ${number(rate(this.angleChanges, this.aimTime))}/с · макс. изменение ${number(this.maxAngleDelta * 180 / Math.PI)}°`,
      `Подтверждённый поворот · кадров ${this.aimFrames} · с изменением угла ${this.angleChanges} (${number(this.angleChanges * 100 / this.aimFrames)}%) · самая долгая остановка ${number(this.longestAimStillMs)} мс`,
      `Оружие при исчерпанном буфере · кадров ${this.weaponDryFrames} · ${number(this.weaponDryMs)} мс`,
      '',
      `Грунт · применено пакетов ${this.terrain.changed.count} · чанки, сред./макс. · изменено ${this.terrain.changed.describe()} · перестроено ${this.terrain.rebuilt.describe()}`,
      `Этапы грунта, мс, сред./макс. · декодирование чанков ${this.terrain.decode.describe()} · хеш ${this.terrain.hash.describe()} · геометрия ${this.terrain.geometry.describe()} · коллайдеры ${this.terrain.colliders.describe()}`,
      `Пик кадра за 500 мс, сред./макс. · после грунта ${this.terrainPeaks.describe()} мс · после взрыва ${this.explosionPeaks.describe()} мс (событий ${this.explosions})`,
      `Вытеснено окон событий ${this.terrainPeaks.overflow + this.explosionPeaks.overflow} · — означает отсутствие данных`,
    ].join('\n');
  }
}
