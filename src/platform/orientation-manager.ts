import type { Container } from 'pixi.js';
import type { OrientationRoot } from './orientation-root';
import { MaxBridge } from './max';
import type { ViewportSize } from './max';

function mobileBrowser() {
  const hints = (navigator as Navigator & { userAgentData?: { mobile?: boolean; platform?: string } }).userAgentData;
  return hints?.mobile === true || hints?.platform === 'Android'
    || /Android|iPhone|iPad|iPod|Windows Phone/i.test(navigator.userAgent)
    // iPadOS can advertise a Mac desktop user agent.
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}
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

export class OrientationManager {
  readonly bridge: MaxBridge;
  private readonly abort = new AbortController();
  private readonly browserIsMobile = mobileBrowser();
  private nativeSize?: ViewportSize;
  private physical = browserViewport();
  private cssMatrix = new DOMMatrixReadOnly();
  private cssInverse = new DOMMatrixReadOnly();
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
  private angle: 0 | 90 = 0;
  canvasWidth = 0;
  canvasHeight = 0;

  constructor(
    private readonly shell: HTMLElement,
    private readonly viewport: HTMLElement,
    private readonly overlay: HTMLElement,
    private root: OrientationRoot | null,
    private onLayout: () => void,
    onBridgeChange?: (bridge: MaxBridge) => void,
  ) {
    const options = { signal: this.abort.signal };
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
      if (this.disposed) return;
      this.refresh();
      onBridgeChange?.(this.bridge);
    }));
    this.refresh();
  }

  setScene(root: OrientationRoot | null, onLayout: () => void) {
    this.root = root;
    this.onLayout = onLayout;
    root?.orient(this.angle, this.canvasWidth);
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
    const platform = this.bridge.platform;
    const maxMobile = platform === 'ios' || platform === 'android';
    const mobile = maxMobile || (platform !== 'desktop' && this.browserIsMobile);
    const rotate = maxMobile && availableHeight > availableWidth;
    this.width = rotate ? availableHeight : availableWidth;
    this.height = rotate ? availableWidth : availableHeight;
    this.canvasWidth = availableWidth;
    this.canvasHeight = availableHeight;
    this.angle = rotate ? 90 : 0;
    const sizeKey = [availableWidth, availableHeight, this.angle].join('/');
    const key = [sizeKey, physical.x, physical.y].join('/');
    this.shell.dataset.mobile = String(mobile);
    this.shell.dataset.maxMobile = String(maxMobile);
    if (key !== this.layoutKey) {
      this.layoutKey = key;
      this.shell.style.left = `${physical.x}px`;
      this.shell.style.top = `${physical.y}px`;
      if (sizeKey !== this.sizeKey) {
        this.sizeKey = sizeKey;
        const matrix = rotate ? [0, 1, -1, 0, availableWidth, 0] : [1, 0, 0, 1, 0, 0];
        this.cssMatrix = new DOMMatrixReadOnly(matrix);
        this.cssInverse = this.cssMatrix.inverse();
        this.shell.style.width = `${availableWidth}px`;
        this.shell.style.height = `${availableHeight}px`;
        this.viewport.style.width = `${this.canvasWidth}px`;
        this.viewport.style.height = `${this.canvasHeight}px`;
        this.overlay.style.transform = rotate ? `matrix(${matrix.join(',')})` : '';
        this.root?.orient(this.angle, availableWidth);
        this.shell.style.setProperty('--game-width', `${this.width}px`);
        this.shell.style.setProperty('--game-height', `${this.height}px`);
        this.shell.dataset.rotated = String(rotate);
      }
      const rect = this.shell.getBoundingClientRect();
      this.origin = { x: rect.left, y: rect.top };
      this.cancelGestures();
    }
  };

  screenToGame(point: ScreenPoint) {
    const local = { x: point.clientX - this.origin.x, y: point.clientY - this.origin.y };
    if (this.angle === 90 && this.root) return this.root.localTransform.applyInverse(local);
    const game = this.cssInverse.transformPoint(local);
    return { x: game.x, y: game.y };
  }

  gameToScreen(point: { x: number; y: number }) {
    const local = this.angle === 90 && this.root ? this.root.localTransform.apply(point) : this.cssMatrix.transformPoint(point);
    return { x: local.x + this.origin.x, y: local.y + this.origin.y };
  }

  viewportToWorld(point: { x: number; y: number }, world: Container) {
    world.updateLocalTransform();
    return world.localTransform.applyInverse(point);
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
