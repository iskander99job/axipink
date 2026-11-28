import type { Container } from 'pixi.js';
import { MaxBridge } from './max';
import type { ViewportSize } from './max';

type Preference = 'auto' | 'on' | 'off';
type ScreenPoint = { clientX: number; clientY: number };

function browserViewport() {
  const visual = window.visualViewport;
  const width = window.innerWidth || document.documentElement.clientWidth;
  const height = window.innerHeight || document.documentElement.clientHeight;
  return {
    width: Math.max(1, Math.floor(Math.min(width, visual?.width || width))),
    height: Math.max(1, Math.floor(Math.min(height, visual?.height || height))),
    x: visual?.offsetLeft ?? 0,
    y: visual?.offsetTop ?? 0,
  };
}

const bridgeStatus = {
  loading: 'загрузка', connected: 'подключён', browser: 'обычный браузер', unavailable: 'недоступен',
};

export class OrientationManager {
  readonly bridge: MaxBridge;
  private readonly abort = new AbortController();
  private readonly output = document.querySelector<HTMLOutputElement>('#platform-metrics')!;
  private readonly preference = document.querySelector<HTMLSelectElement>('#virtual-orientation')!;
  private nativeSize?: ViewportSize;
  private physical = browserViewport();
  private inverse = new DOMMatrixReadOnly();
  private layoutKey = '';
  private sizeKey = '';
  private origin = { x: 0, y: 0 };
  private readonly down = new Set<number>();
  private readonly interrupted = new Set<number>();
  private interruptedRelease?: { target: EventTarget | null; time: number };
  private timer?: number;
  private requestRevision = 0;
  private requesting = false;
  private pendingRequest = false;
  private disposed = false;
  width = 0;
  height = 0;
  angle: 0 | 90 = 0;

  constructor(private readonly shell: HTMLElement, private readonly onLayout: () => void) {
    const options = { signal: this.abort.signal };
    this.preference.addEventListener('change', this.apply, options);
    shell.addEventListener('pointerdown', ({ pointerId }) => {
      this.interrupted.delete(pointerId);
      this.interruptedRelease = undefined;
      this.down.add(pointerId);
    }, { ...options, capture: true });
    window.addEventListener('pointerup', (event) => {
      if (this.down.delete(event.pointerId) && this.interrupted.has(event.pointerId)) {
        this.interruptedRelease = { target: event.target, time: event.timeStamp };
        window.setTimeout(() => {
          if (!this.down.has(event.pointerId)) this.interrupted.delete(event.pointerId);
        }, 420);
      }
    }, { ...options, capture: true });
    window.addEventListener('pointercancel', ({ pointerId }) => {
      this.down.delete(pointerId);
      this.interrupted.delete(pointerId);
    }, { ...options, capture: true });
    shell.addEventListener('click', (event) => {
      if (event.detail === 0) return;
      const release = this.interruptedRelease;
      const interrupted = 'pointerId' in event && typeof event.pointerId === 'number' && event.pointerId >= 0
        ? this.interrupted.has(event.pointerId)
        : release && release.target === event.target && event.timeStamp - release.time < 420;
      if (interrupted) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }, { ...options, capture: true });
    window.addEventListener('resize', this.refresh, options);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) this.refresh(); }, options);
    window.addEventListener('orientationchange', this.orientationChanged, options);
    window.screen.orientation?.addEventListener('change', this.orientationChanged, options);
    window.visualViewport?.addEventListener('resize', this.refresh, options);
    window.visualViewport?.addEventListener('scroll', this.refresh, options);
    this.bridge = new MaxBridge(() => queueMicrotask(() => {
      if (!this.disposed) this.refresh();
    }));
    this.refresh();
  }

  private readonly orientationChanged = () => {
    const previous = this.layoutKey;
    this.refresh();
    if (this.layoutKey === previous) this.cancelGestures();
  };

  private cancelGestures() {
    for (const id of this.down) this.interrupted.add(id);
    this.onLayout();
  }

  private readonly refresh = () => {
    const next = browserViewport();
    if (next.width !== this.physical.width || next.height !== this.physical.height) {
      this.requestRevision++;
      this.nativeSize = undefined;
    }
    this.physical = next;
    this.apply();
    window.clearTimeout(this.timer);
    if (this.bridge.status === 'connected') {
      this.timer = window.setTimeout(() => { void this.readNativeSize(); }, 120);
    }
  };

  private async readNativeSize() {
    if (this.requesting) {
      this.pendingRequest = true;
      return;
    }
    const revision = this.requestRevision;
    this.requesting = true;
    const size = await this.bridge.viewport();
    this.requesting = false;
    if (this.disposed) return;
    if (revision === this.requestRevision) {
      this.nativeSize = size;
      this.apply();
    }
    if (this.pendingRequest) {
      this.pendingRequest = false;
      void this.readNativeSize();
    }
  }

  private readonly apply = () => {
    const { physical, nativeSize } = this;
    // Native can answer with the previous orientation while the WebView is resizing.
    const nativePortrait = nativeSize && nativeSize.height > nativeSize.width;
    const matched = nativeSize && nativePortrait === (physical.height > physical.width) ? nativeSize : undefined;
    const availableWidth = Math.max(1, Math.floor(Math.min(physical.width, matched?.width ?? physical.width)));
    const availableHeight = Math.max(1, Math.floor(Math.min(physical.height, matched?.height ?? physical.height)));
    const mobile = this.bridge.platform === 'ios' || this.bridge.platform === 'android';
    const mode = this.preference.value as Preference;
    const portrait = availableHeight > availableWidth;
    const rotate = portrait && (mode === 'on' || (mode === 'auto' && mobile));
    this.width = rotate ? availableHeight : availableWidth;
    this.height = rotate ? availableWidth : availableHeight;
    this.angle = rotate ? 90 : 0;
    const sizeKey = [this.width, this.height, this.angle].join('/');
    const key = [sizeKey, physical.x, physical.y].join('/');
    this.shell.dataset.mobile = String(mobile);
    if (key !== this.layoutKey) {
      this.layoutKey = key;
      this.shell.style.left = `${physical.x}px`;
      this.shell.style.top = `${physical.y}px`;
      if (sizeKey !== this.sizeKey) {
        this.sizeKey = sizeKey;
        const matrix = rotate ? [0, 1, -1, 0, availableWidth, 0] : [1, 0, 0, 1, 0, 0];
        this.inverse = new DOMMatrixReadOnly(matrix).inverse();
        this.shell.style.width = `${this.width}px`;
        this.shell.style.height = `${this.height}px`;
        this.shell.style.transform = `matrix(${matrix.join(',')})`;
        this.shell.style.setProperty('--game-width', `${this.width}px`);
        this.shell.style.setProperty('--game-height', `${this.height}px`);
        this.shell.dataset.rotated = String(rotate);
      }
      const rect = this.shell.getBoundingClientRect();
      this.origin = { x: rect.left, y: rect.top };
      this.cancelGestures();
    }
    const orientation = rotate ? 'виртуальная альбомная' : portrait ? 'портретная' : 'альбомная';
    this.output.textContent = [
      `Platform ${this.bridge.platform ?? 'browser'}`,
      `Device ${this.bridge.deviceName ?? '—'}`,
      `MAX version ${this.bridge.version ?? '—'}`,
      `Фактический viewport ${availableWidth}×${availableHeight}`,
      `WebView ${physical.width}×${physical.height}`,
      `MAX viewport ${nativeSize ? `${nativeSize.width}×${nativeSize.height}` : '—'}`,
      `Игровой ${this.width}×${this.height}`,
      `${orientation} · ${this.angle}°`,
      `MAX Bridge ${bridgeStatus[this.bridge.status]}`,
    ].join(' · ');
  };

  screenToViewport(point: ScreenPoint) {
    const relative = this.inverse.transformPoint({ x: point.clientX - this.origin.x, y: point.clientY - this.origin.y });
    return { x: relative.x, y: relative.y };
  }

  viewportToWorld(point: { x: number; y: number }, world: Container) {
    return world.toLocal(point);
  }

  contains(point: { x: number; y: number }) {
    return point.x >= 0 && point.y >= 0 && point.x < this.width && point.y < this.height;
  }

  dispose() {
    this.disposed = true;
    this.abort.abort();
    window.clearTimeout(this.timer);
    this.bridge.dispose();
  }
}
