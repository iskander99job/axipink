import { readMaxProfile } from './user-profile';

const sdkUrl = 'https://st.max.ru/js/max-web-app.js';
const duelBot = (import.meta.env.VITE_MAX_BOT_USERNAME ?? 'se15169209_bot').trim();
export type MaxPlatform = 'ios' | 'android' | 'desktop' | 'web';
export type BridgeStatus = 'loading' | 'connected' | 'browser' | 'unavailable';
export interface ViewportSize { width: number; height: number }

interface MaxWebApp {
  readonly platform: MaxPlatform | null;
  readonly initData?: string;
  readonly initDataUnsafe?: { readonly user?: unknown; readonly start_param?: string } | null;
  getViewportSize?(): Promise<{ width: string; height: string }>;
  shareMaxContent?(params: { text: string; link: string }): Promise<{ status: 'shared' | 'cancelled' }>;
  ready?(): void;
  enableClosingConfirmation?(): void;
  disableClosingConfirmation?(): void;
}

declare global {
  interface Window { WebApp?: MaxWebApp }
}

function parseSize(value: unknown) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && /^\d+(?:\.\d+)?(?:px)?$/i.test(value.trim())) return Number.parseFloat(value);
  return NaN;
}

export class MaxBridge {
  private app?: MaxWebApp;
  private battleActive = false;
  private confirmed?: boolean;
  private gameReady = false;
  private announcedReady = false;
  private sdk?: HTMLScriptElement;
  private timer?: number;
  private disposed = false;
  status: BridgeStatus = 'loading';

  constructor(private readonly onChange: () => void) {
    if (window.WebApp) {
      this.connect();
      return;
    }
    const script = document.createElement('script');
    script.src = sdkUrl;
    script.async = true;
    script.onload = () => this.connect();
    script.onerror = () => this.unavailable();
    this.sdk = script;
    this.timer = window.setTimeout(() => this.unavailable(), 5000);
    document.head.append(script);
  }

  get initData() { return this.app?.initData; }
  get startParam() { return this.app?.initDataUnsafe?.start_param; }
  get canShareDuelInvite() { return !!duelBot && typeof this.app?.shareMaxContent === 'function'; }
  get profile() { return readMaxProfile(this.app?.initDataUnsafe?.user); }
  get platform() { return this.app?.platform ?? null; }

  private connect() {
    if (this.disposed) return;
    window.clearTimeout(this.timer);
    const app = window.WebApp;
    this.app = app?.platform ? app : undefined;
    this.status = this.app ? 'connected' : app ? 'browser' : 'unavailable';
    this.syncNativeState();
    this.onChange();
  }

  private unavailable() {
    if (this.disposed) return;
    window.clearTimeout(this.timer);
    this.status = 'unavailable';
    this.onChange();
  }

  shareDuelInvite(code: string) {
    if (!duelBot) return;
    return this.app?.shareMaxContent?.({
      text: 'Приглашаю тебя на дуэль!',
      link: `https://max.ru/${encodeURIComponent(duelBot)}?startapp=${code}`,
    });
  }

  async viewport(): Promise<ViewportSize | undefined> {
    try {
      const raw = await this.app?.getViewportSize?.();
      if (!raw) return;
      const width = parseSize(raw.width), height = parseSize(raw.height);
      if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) return { width, height };
    } catch {
      // Older clients and ordinary browsers rely on visualViewport.
    }
  }

  ready() {
    this.gameReady = true;
    this.syncNativeState();
  }

  setBattleActive(active: boolean) {
    if (this.battleActive === active) return;
    this.battleActive = active;
    this.syncNativeState();
  }

  private syncNativeState() {
    const app = this.app;
    if (!app) return;
    if (this.gameReady && !this.announcedReady) {
      this.announcedReady = true;
      try { app.ready?.(); } catch { /* Optional native notification. */ }
    }
    if (this.confirmed !== this.battleActive) {
      this.confirmed = this.battleActive;
      try {
        if (this.battleActive) app.enableClosingConfirmation?.();
        else app.disableClosingConfirmation?.();
      } catch { /* The browser can continue if the native method is unavailable. */ }
    }
  }

  dispose() {
    this.setBattleActive(false);
    this.disposed = true;
    window.clearTimeout(this.timer);
    if (this.sdk) this.sdk.onload = this.sdk.onerror = null;
  }
}
