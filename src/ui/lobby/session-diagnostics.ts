import type { GameApiStatus } from '../../network/game-api';
import './session-diagnostics.css';

const storageKey = 'max-session-diagnostics';
const initTtl = 60;
type Endpoint = 'AUTH' | 'PLAYER';
type TokenSource = 'sessionStorage' | 'login' | 'none';
type DiagnosticEvent = { time: number; label: string };

let history: DiagnosticEvent[] = [];
let previousScope: string | undefined;
try {
  const saved = JSON.parse(sessionStorage.getItem(storageKey) ?? 'null');
  if (Array.isArray(saved?.history)) history = saved.history.slice(-5);
  if (typeof saved?.scope === 'string') previousScope = saved.scope;
} catch { /* Diagnostics still work without storage. */ }

let bridge = 'loading';
let authDate: number | undefined;
let issuedAt: number | undefined;
let expiresAt: number | undefined;
let initComparison = '—';
let source: TokenSource = 'none';
let lastEvent = '—';
let lastError = '—';
let lastRequest = '—';
let lastStatus: GameApiStatus | '—' = '—';
let screenReason: string | undefined;
const statuses: Partial<Record<Endpoint, number>> = {};

function record(label: string) {
  history = [...history.slice(-4), { time: Date.now(), label }];
  try {
    sessionStorage.setItem(storageKey, JSON.stringify({ history, scope: previousScope }));
  } catch { /* Diagnostics still work without storage. */ }
}

export function recordSessionError(location: string, detail: string) {
  lastError = `${location}: ${detail}`;
  record(lastError);
}

export function recordGameApiResult(method: string, pathname: string, status: GameApiStatus) {
  // Seat URLs contain a battle ID. Keep only the route template, without query parameters.
  const path = pathname.replace(/^\/api\/duel-invites\/[^/]+\/seat$/, '/api/duel-invites/:id/seat');
  lastRequest = `${method} ${path}`;
  lastStatus = status;
  const endpoint = pathname === '/api/auth/max' ? 'AUTH' : pathname === '/api/player' ? 'PLAYER' : undefined;
  if (endpoint && typeof status === 'number') statuses[endpoint] = status;
  if (typeof status !== 'number' || status >= 400) {
    recordSessionError(lastRequest, typeof status === 'number' ? `HTTP ${status}` : status);
  } else {
    record(`${lastRequest} ${status}`);
  }
}

export function recordStartupFailure(reason: string) {
  screenReason = reason;
  record(`STARTUP ERROR ${reason}`);
}

function timestamp(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function recordMaxBridge(status: string, initData: string | undefined) {
  bridge = status;
  const date = initData ? new URLSearchParams(initData).get('auth_date') : null;
  authDate = date && /^\d+$/.test(date) ? timestamp(Number(date)) : undefined;
}

// Use the existing session scope for comparison across reloads. Display only the comparison.
export function recordInitScope(scope: string | undefined) {
  if (!scope) return;
  initComparison = !previousScope ? 'first seen' : previousScope === scope ? 'unchanged' : 'changed';
  previousScope = scope;
  record(`INIT ${initComparison}`);
}

export function recordSessionToken(tokenSource: TokenSource, token?: string) {
  source = tokenSource;
  issuedAt = expiresAt = undefined;
  if (token) {
    try {
      const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
      issuedAt = timestamp(payload?.iat);
      expiresAt = timestamp(payload?.exp);
    } catch { /* A missing timestamp is shown as unknown. */ }
    record(`TOKEN ${source}`);
  }
}

// Only known error categories reach the panel, never exception messages or response bodies.
export function diagnosticErrorKind(error: unknown) {
  if (error instanceof Error) {
    if (error.name === 'TimeoutError') return 'timeout';
    if (error.name === 'AbortError') return 'aborted';
    if (error instanceof SyntaxError) return 'invalid JSON';
    if (error instanceof TypeError) return 'TypeError';
  }
  return 'failed';
}

function duration(seconds: number) {
  const absolute = Math.abs(seconds);
  return `${seconds < 0 ? '-' : ''}${String(Math.floor(absolute / 60)).padStart(2, '0')}:${String(absolute % 60).padStart(2, '0')}`;
}

export function mountSessionDiagnostics(overlay: HTMLElement, state: () => { lobby: boolean; ready: boolean }) {
  const panel = document.createElement('aside');
  panel.id = 'max-session-diagnostics';
  panel.setAttribute('aria-label', 'Диагностика сессии MAX');
  const summary = document.createElement('div');
  const init = document.createElement('div');
  const jwt = document.createElement('div');
  const requests = document.createElement('div');
  const lastResult = document.createElement('div');
  const lobby = document.createElement('div');
  const lifecycle = document.createElement('div');
  const events = document.createElement('div');
  events.className = 'session-diagnostics-events';
  panel.append(summary, init, jwt, requests, lastResult, lobby, lifecycle, events);
  overlay.append(panel);
  const build = import.meta.env.VITE_BUILD_COMMIT.slice(0, 7);
  const clock = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  let renderedHistory: DiagnosticEvent[] | undefined;

  function timing(line: HTMLElement, name: string, now: number, start?: number, expiry?: number, expired = false) {
    const age = start === undefined ? '—' : duration(now - start);
    const ttl = expiry === undefined ? '—' : duration(Math.max(0, expiry - now));
    line.textContent = `${name}: ${age} | TTL: ${expired ? 'EXPIRED' : ttl}`;
    line.classList.toggle('session-diagnostics-expired', expired);
  }

  function render() {
    const now = Math.floor(Date.now() / 1000);
    const initExpiry = authDate === undefined ? undefined : authDate + initTtl;
    const { lobby: visible, ready } = state();
    summary.textContent = `BUILD: ${build} | MAX: ${bridge}`;
    timing(init, 'INIT', now, authDate, initExpiry, initExpiry !== undefined && now > initExpiry);
    init.textContent += ` | ${initComparison}`;
    timing(jwt, 'JWT', now, issuedAt, expiresAt, expiresAt !== undefined && now >= expiresAt);
    requests.textContent = `TOKEN: ${source} | AUTH: ${statuses.AUTH ?? '—'} | PLAYER: ${statuses.PLAYER ?? '—'}`;
    lastResult.textContent = `REQUEST: ${lastRequest} | STATUS: ${lastStatus}`;
    lobby.textContent = `LOBBY: ${visible ? 'visible' : 'hidden'} | READY: ${ready}`;
    lifecycle.textContent = `EVENT: ${lastEvent} | ERROR: ${screenReason ? `${screenReason} · ` : ''}${lastError}`;
    if (renderedHistory !== history) {
      events.textContent = history.map(({ time, label }) => `${clock.format(time)} ${label}`).join('\n');
      renderedHistory = history;
    }
  }

  function pageEvent(event: string) {
    lastEvent = event;
    record(event);
    render();
  }

  const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
  pageEvent(navigation?.type ?? 'navigate');
  for (const event of ['pageshow', 'pagehide', 'focus', 'blur']) {
    window.addEventListener(event, () => pageEvent(event));
  }
  document.addEventListener('visibilitychange', () => pageEvent(`visibility: ${document.visibilityState}`));
  window.setInterval(render, 1000);
  return pageEvent;
}
