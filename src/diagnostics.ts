import type { PhysicsStats, PhysicsWorld } from './physics-world';

const durationMs = 30_000;

function summarize(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const mean = samples.reduce((sum, value) => sum + value, 0) / samples.length;
  const percentile = (p: number) => sorted[Math.ceil(p * sorted.length) - 1];
  return { fps: 1000 / mean, meanMs: mean, p95Ms: percentile(0.95), p99Ms: percentile(0.99) };
}

interface Settings {
  dpr: number;
  deviceDpr: number;
  antialias: boolean;
  vertices: number;
  triangles: number;
  viewportWidth: number;
  viewportHeight: number;
  canvasWidth: number;
  canvasHeight: number;
  canvasCssWidth: number;
  canvasCssHeight: number;
  resizeCount: number;
  orientationMode: string;
  orientationAngle: number;
}

interface Result {
  startedAt: string;
  targetDurationMs: number;
  elapsedMs: number;
  settings: Settings;
  frameCount: number;
  summary: ReturnType<typeof summarize>;
  frameTimesMs: number[];
}

export class Diagnostics {
  private readonly panel = document.querySelector<HTMLDetailsElement>('#debug-panel')!;
  private readonly platform = document.querySelector<HTMLOutputElement>('#platform-metrics')!;
  private readonly metrics = document.querySelector<HTMLOutputElement>('#metrics')!;
  private readonly physics = document.querySelector<HTMLOutputElement>('#physics-metrics')!;
  private readonly character = document.querySelector<HTMLOutputElement>('#character-metrics')!;
  private readonly effects = document.querySelector<HTMLOutputElement>('#effects-metrics')!;
  private readonly status = document.querySelector<HTMLParagraphElement>('#status')!;
  private readonly run = document.querySelector<HTMLButtonElement>('#run')!;
  private readonly download = document.querySelector<HTMLButtonElement>('#export')!;
  readonly antialias = document.querySelector<HTMLInputElement>('#antialias')!;
  readonly dpr = document.querySelector<HTMLSelectElement>('#dpr')!;

  private sandbox = true;
  private lastFrame = 0;
  private interval: number[] = [];
  private lastUpdate = -Infinity;
  private statusMessage?: string;
  private controlsRunning = false;
  private result?: Result;
  private test?: {
    startedAt: string;
    firstFrame?: number;
    settings: Settings;
    samples: number[];
  };

  constructor(
    private readonly getSettings: () => Settings,
    private readonly animate: (progress: number) => void,
    private readonly getPhysics: () => PhysicsStats | undefined,
    private readonly getCharacter: () => ReturnType<PhysicsWorld['characterStats']> | undefined,
    private readonly getEffects: () => { particles: number; effects: number },
    private readonly getPlatform: () => string,
  ) {
    this.antialias.disabled = false;
    this.run.disabled = false;
    this.dpr.disabled = false;
    this.run.onclick = () => {
      if (document.hidden || !this.sandbox) return;
      this.test = { startedAt: new Date().toISOString(), settings: this.getSettings(), samples: [] };
      this.setRunning(true);
      this.showStatus('Стресс-тест · 30 с');
    };
    this.download.onclick = () => {
      if (!this.result) return;
      const blob = new Blob([JSON.stringify(this.result, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'camera-stress.json';
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    };
  }

  setSandbox(enabled: boolean) {
    this.sandbox = enabled;
    if (!enabled) this.reset('Стресс-тест прерван при переходе в режим боя.');
    this.syncControls();
  }

  get running() { return this.test !== undefined; }

  reset(reason: string) {
    this.lastFrame = 0;
    this.interval = [];
    if (!this.test) return;
    this.test = undefined;
    this.setRunning(false);
    this.showStatus(reason);
  }

  frame(now: number, getZoom: () => number) {
    const delta = this.lastFrame ? now - this.lastFrame : 0;
    this.lastFrame = now;

    const test = this.test;
    if (test) {
      if (test.firstFrame === undefined) {
        test.firstFrame = now;
        this.animate(0);
      } else {
        if (delta > 0) test.samples.push(delta);
        const elapsedMs = now - test.firstFrame;
        this.animate(Math.min(1, elapsedMs / durationMs));
        if (elapsedMs >= durationMs) {
          this.result = {
            startedAt: test.startedAt,
            targetDurationMs: durationMs,
            elapsedMs,
            settings: test.settings,
            frameCount: test.samples.length,
            summary: summarize(test.samples),
            frameTimesMs: test.samples,
          };
          this.test = undefined;
          this.setRunning(false);
          this.showStatus(`Готово · ${test.samples.length} кадров`);
        }
      }
    }

    if (!this.panel.open || document.hidden) {
      this.interval.length = 0;
      return;
    }
    if (delta > 0) this.interval.push(delta);
    if (now - this.lastUpdate < 250) return;
    this.lastUpdate = now;
    this.syncControls();
    const settings = this.getSettings();
    const { dpr, vertices, triangles } = settings;
    const { particles, effects } = this.getEffects();
    const effectText = `Частицы ${particles} · Эффекты ${effects}`;
    if (this.effects.textContent !== effectText) this.effects.textContent = effectText;
    const platform = [
      this.getPlatform(),
      `Canvas ${settings.canvasWidth}×${settings.canvasHeight} px (${settings.canvasCssWidth}×${settings.canvasCssHeight} CSS px)`,
      `Камера ${settings.viewportWidth}×${settings.viewportHeight}`,
      `renderer.resize ×${settings.resizeCount}`,
    ].join(' · ');
    if (this.platform.textContent !== platform) this.platform.textContent = platform;
    const { fps, meanMs, p95Ms, p99Ms } = this.interval.length
      ? summarize(this.interval) : { fps: 0, meanMs: 0, p95Ms: 0, p99Ms: 0 };
    this.metrics.textContent = [
      fps ? `${fps.toFixed(1)} FPS` : 'FPS —', `${meanMs.toFixed(1)} мс`,
      `p95 ${p95Ms.toFixed(1)} мс`, `p99 ${p99Ms.toFixed(1)} мс`,
      `DPR ${dpr}`, `zoom ${getZoom().toFixed(2)}×`,
      `${vertices.toLocaleString('ru')} вершин`, `${triangles.toLocaleString('ru')} треугольников`,
    ].join(' · ');
    const physics = this.getPhysics();
    if (physics) {
      this.physics.hidden = false;
      const ms = (time: number) => `${time.toFixed(2)} мс`;
      this.physics.textContent = [
        `Шаг физики ${ms(physics.stepMs)}`,
        `Тела ${physics.bodies} (активные ${physics.active}, спящие ${physics.sleeping})`,
        `Коллайдеры ${physics.colliders}`,
        `Снаряды ${physics.projectiles}`,
        `Взрыв ${ms(physics.explosionMs)}`,
        `Обновление коллайдеров ${ms(physics.terrainMs)}`,
        `Чанки ${physics.changedChunks}`,
        `Difference ${ms(physics.differenceMs)}`,
        `Триангуляция ${ms(physics.triangulationMs)}`,
      ].join(' · ');
    }
    const character = this.getCharacter();
    if (character) {
      this.character.hidden = false;
      this.character.textContent = [
        `Grounded ${character.grounded ? 'да' : 'нет'}`,
        `Персонаж ${character.active + 1}/${character.count}`,
        `${character.animation} · ${character.state}`,
        `v (${character.vx.toFixed(0)}, ${character.vy.toFixed(0)}) ед/с`,
        `Наклон ${character.angle === undefined ? '—' : `${character.angle.toFixed(1)}°`}`,
        `x ${character.x.toFixed(1)} · y ${character.y.toFixed(1)}`,
        `Модели: ${character.vertices.toLocaleString('ru')} вершин · ${character.triangles.toLocaleString('ru')} треугольников`,
      ].join(' · ');
    }
    this.interval = [];
    if (this.test?.firstFrame !== undefined) {
      const remaining = Math.ceil((durationMs - (now - this.test.firstFrame)) / 1000);
      this.showStatus(`Стресс-тест · ${remaining} с`);
    }
    if (this.statusMessage !== undefined && this.status.textContent !== this.statusMessage) {
      this.status.hidden = false;
      this.status.textContent = this.statusMessage;
    }
  }

  setRendererChanging(changing: boolean) {
    this.setRunning(changing);
  }

  showStatus(message: string) { this.statusMessage = message; }

  private setRunning(running: boolean) {
    this.controlsRunning = running;
    this.syncControls();
  }

  private syncControls() {
    if (!this.panel.open) return;
    const running = this.controlsRunning;
    this.antialias.disabled = running;
    this.dpr.disabled = running;
    this.run.disabled = running || !this.sandbox;
    this.download.disabled = running || !this.sandbox || !this.result;
  }
}
