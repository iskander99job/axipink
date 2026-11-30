import type { Container, Geometry, WebGLRenderer } from 'pixi.js';
import type { OrientationManager, OrientationMode } from './platform/orientation-manager';

const sections = {
  physics: 'Физика (фикс. шаг)',
  characters: 'Персонажи / анимация',
  camera: 'Камера',
  snapshots: 'Snapshots / грунт',
  interpolation: 'Сетевая интерполяция',
  effects: 'Эффекты',
  pixi: 'PixiJS (CPU)',
  groups: '↳ Пересборка групп',
};
type Section = keyof typeof sections;

// There is no sampling or renderer instrumentation until the overlay is enabled.
export let diagnostics: PerformanceDiagnostics | undefined;

function visibleObjects(root: Container): number {
  if (!root.visible || !root.renderable) return 0;
  let count = 1;
  for (const child of root.children) count += visibleObjects(child);
  return count;
}

export class PerformanceDiagnostics {
  private readonly panel = document.querySelector<HTMLElement>('#performance-panel')!;
  private readonly output = this.panel.querySelector<HTMLPreElement>('pre')!;
  private readonly toggle = document.querySelector<HTMLButtonElement>('#fps')!;
  private readonly legs = this.panel.querySelector<HTMLInputElement>('#performance-legs')!;
  private readonly effects = this.panel.querySelector<HTMLInputElement>('#performance-effects')!;
  private readonly camera = this.panel.querySelector<HTMLInputElement>('#performance-camera')!;
  private readonly orientationMode = this.panel.querySelector<HTMLSelectElement>('#performance-orientation')!;
  private readonly copy = this.panel.querySelector<HTMLButtonElement>('#performance-copy')!;
  private readonly fallback = this.panel.querySelector<HTMLTextAreaElement>('textarea')!;
  private readonly listeners = new AbortController();
  private readonly totals: Record<Section, number> = {
    physics: 0, characters: 0, camera: 0, snapshots: 0, interpolation: 0, effects: 0, pixi: 0, groups: 0,
  };
  private windowStart?: number;
  private frames = 0;
  private frameWork = 0;
  private maxFrame = 0;
  private slowFrames = 0;
  private longFrames = 0;
  private snapshots = 0;
  private rebuilds = 0;
  private draws = 0;
  private triangles = 0;
  private report = '';
  private restoreRenderer?: () => void;
  legsOff = false;
  effectsOff = false;
  cameraOff = false;

  constructor(private readonly renderer: WebGLRenderer, private readonly root: Container,
    private readonly lan: boolean, private readonly settingsChanged: () => void,
    private readonly orientation: OrientationManager, private readonly resizeCount: () => number) {
    const { signal } = this.listeners;
    this.toggle.addEventListener('click', () => this.setEnabled(diagnostics !== this), { signal });
    this.panel.querySelector('button[data-close]')!.addEventListener('click', () => this.setEnabled(false), { signal });
    this.panel.addEventListener('change', (event) => {
      if (event.target === this.fallback) return;
      if (event.target === this.orientationMode) {
        this.orientation.setDiagnosticMode(this.orientationMode.value as OrientationMode);
        return;
      }
      this.legsOff = this.legs.checked;
      this.cameraOff = this.camera.checked;
      if (this.effectsOff !== this.effects.checked) {
        this.effectsOff = this.effects.checked;
        this.settingsChanged();
      }
      this.reset();
    }, { signal });
    this.copy.addEventListener('click', async () => {
      if (!this.report) return;
      try {
        await navigator.clipboard.writeText(this.report);
        this.copy.textContent = 'Скопировано';
      } catch {
        this.fallback.value = this.report;
        this.fallback.hidden = false;
        this.fallback.focus();
        this.fallback.select();
      }
    }, { signal });
  }

  addPhysics(elapsed: number) { this.totals.physics += elapsed; }

  record(section: Section, start: number) {
    this.totals[section] += performance.now() - start;
    if (section === 'snapshots') this.snapshots++;
  }

  private setEnabled(enabled: boolean) {
    diagnostics = enabled ? this : undefined;
    this.panel.hidden = !enabled;
    this.toggle.setAttribute('aria-expanded', String(enabled));
    if (enabled) this.instrumentRenderer();
    else {
      this.restoreRenderer?.();
      this.restoreRenderer = undefined;
      this.legs.checked = this.effects.checked = this.camera.checked = false;
      this.legsOff = this.effectsOff = this.cameraOff = false;
      this.orientation.setDiagnosticMode();
    }
    this.settingsChanged();
    this.reset();
  }

  private instrumentRenderer() {
    // PixiJS 8 uses these methods to build group instructions and submit WebGL geometry.
    const group = this.renderer.renderGroup as unknown as {
      _buildInstructions?: (...args: unknown[]) => void;
    };
    const build = group._buildInstructions;
    const geometry = this.renderer.geometry;
    const draw = geometry.draw;
    const activeGeometry = geometry as unknown as { _activeGeometry?: Geometry };
    if (build) {
      group._buildInstructions = (...args) => {
        const start = performance.now();
        build.apply(group, args);
        this.record('groups', start);
        this.rebuilds++;
      };
    }
    geometry.draw = (topology, size, start, instances) => {
      const shape = activeGeometry._activeGeometry;
      const mode = topology || shape?.topology;
      const count = size || (shape?.indexBuffer
        ? shape.indexCount || shape.indexBuffer.data.length
        : shape?.vertexCount ?? 0);
      const triangles = mode === 'triangle-list' ? Math.floor(count / 3)
        : mode === 'triangle-strip' ? Math.max(0, count - 2) : 0;
      this.draws++;
      this.triangles += triangles * (instances ?? shape?.instanceCount ?? 1);
      return draw.call(geometry, topology, size, start, instances);
    };
    this.restoreRenderer = () => {
      if (build) delete group._buildInstructions;
      delete (geometry as Partial<typeof geometry>).draw;
    };
  }

  private clearWindow() {
    for (const key of Object.keys(sections) as Section[]) this.totals[key] = 0;
    this.frames = this.frameWork = this.maxFrame = this.slowFrames = this.longFrames = 0;
    this.snapshots = this.rebuilds = this.draws = this.triangles = 0;
  }

  reset() {
    this.clearWindow();
    this.windowStart = undefined;
    this.report = '';
    this.orientationMode.value = this.orientation.mode;
    this.output.textContent = 'Сбор данных…';
    this.copy.disabled = true;
    this.copy.textContent = 'Копировать';
    this.fallback.hidden = true;
  }

  frame(now: number, interval: number, start: number) {
    if (this.windowStart === undefined) {
      this.clearWindow();
      this.windowStart = now;
      return;
    }
    this.frames++;
    this.frameWork += performance.now() - start;
    this.maxFrame = Math.max(this.maxFrame, interval);
    if (interval > 1000 / 30) this.slowFrames++;
    if (interval >= 50) this.longFrames++;
    const elapsed = now - this.windowStart;
    if (elapsed < 1000) return;

    const ms = (total: number) => (total / this.frames).toFixed(2);
    const timings = (Object.keys(sections) as Section[]).map((key) => {
      const unavailable = (key === 'physics' && this.lan)
        || ((key === 'snapshots' || key === 'interpolation') && !this.lan);
      return `${sections[key]}: ${unavailable ? '—' : ms(this.totals[key]) + ' мс'}`;
    });
    const { canvas, gl, resolution } = this.renderer;
    const rect = canvas.getBoundingClientRect();
    const canvasCss = getComputedStyle(canvas);
    this.report = [
      `${this.lan ? 'LAN' : 'Локально'} · ${(this.frames * 1000 / elapsed).toFixed(1)} FPS`,
      `Кадр: ${ms(elapsed)} мс · CPU: ${ms(this.frameWork)} мс`,
      ...this.orientation.describeLayout(),
      `Canvas CSS ${canvasCss.width}×${canvasCss.height} → экран ${rect.width.toFixed(1)}×${rect.height.toFixed(1)}`,
      `CSS canvas: ${canvasCss.transform}`,
      `Framebuffer ${gl.drawingBufferWidth}×${gl.drawingBufferHeight} · DPR ${resolution}/${window.devicePixelRatio} · resize ${this.resizeCount()}`,
      `Макс.: ${this.maxFrame.toFixed(1)} мс · >33⅓: ${this.slowFrames} · ≥50: ${this.longFrames}`,
      ...timings,
      `Групп пересобрано: ${this.rebuilds} · сетевых событий: ${this.snapshots}`,
      `На кадр: ${ms(this.draws)} draw calls · ${Math.round(this.triangles / this.frames)} треуг.`,
      `Видимых узлов сцены: ${visibleObjects(this.root)}`,
      `Отключено: ${[this.legsOff && 'ноги', this.effectsOff && 'эффекты', this.cameraOff && 'слежение'].filter(Boolean).join(', ') || '—'}`,
    ].join('\n');
    this.output.textContent = this.report;
    this.copy.disabled = false;
    this.clearWindow();
    this.windowStart = now;
  }

  dispose() {
    if (diagnostics === this) this.setEnabled(false);
    this.listeners.abort();
  }
}
