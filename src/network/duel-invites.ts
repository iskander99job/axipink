import { duelConfig, duelIdPattern, invalidDuelInvite } from './duel-config';
import type { BattleClient, connectCreatorDuel } from './battle-client';

type Seat = Parameters<typeof connectCreatorDuel>[1];
export type DuelEntry = { code: string } | { id: string };
export type PreparedInvite = { code: string; expiresAt: number };
type OpenedDuel = { current: string } | { outcome: string } | { battleId: string; network: BattleClient };

export class DuelInviteError extends Error {}

export class DuelInvites {
  private readonly lastBattleKey: string;
  private draft?: { code: string; createdAt: number; prepared?: PreparedInvite };
  private preparation?: Promise<PreparedInvite>;

  constructor(private readonly apiUrl: string, private readonly headers: Headers, playerId: string) {
    this.lastBattleKey = `last-duel-invite:${apiUrl}:${playerId}:`;
  }

  rememberBattle(id?: string) {
    try {
      if (id) localStorage.setItem(this.lastBattleKey, id);
      else localStorage.removeItem(this.lastBattleKey);
    } catch { /* Storage may be unavailable. */ }
  }

  private async request(path: string, options: { signal: AbortSignal; method?: 'POST'; code?: string }) {
    const headers = new Headers(this.headers);
    if (options.code) headers.set('Content-Type', 'application/json');
    try {
      return await fetch(new URL(path, this.apiUrl), {
        method: options.method, signal: options.signal, headers, cache: 'no-store',
        body: options.code ? JSON.stringify({ code: options.code }) : undefined,
      });
    } catch {
      throw new DuelInviteError('Не удалось связаться с сервером поединков. Проверьте соединение.');
    }
  }

  private checkResponse(response: Response, fallback: string) {
    if (response.ok) return;
    if (response.status === 401) throw new DuelInviteError('Сессия MAX истекла. Откройте игру заново через MAX.');
    if (response.status === 403) throw new DuelInviteError('Аккаунту недоступны онлайн-поединки.');
    if (response.status >= 500) throw new DuelInviteError('Сервис поединков временно недоступен.');
    throw new DuelInviteError(fallback);
  }

  async open(entry: DuelEntry, signal: AbortSignal): Promise<OpenedDuel> {
    if ('id' in entry && !duelIdPattern.test(entry.id)) throw new DuelInviteError(invalidDuelInvite);
    const response = await this.request('code' in entry ? '/api/duel-invites/open' : `/api/duel-invites/${entry.id}/seat`, {
      method: 'POST', signal, code: 'code' in entry ? entry.code : undefined,
    });
    if (response.status === 409) {
      const conflict = await response.json() as { current?: string; error?: string };
      if (conflict.current && duelIdPattern.test(conflict.current)) return { current: conflict.current };
      if (conflict.error === 'seat_taken') throw new DuelInviteError('Место в поединке уже занято');
      if (conflict.error === 'return_expired') throw new DuelInviteError('Время переподключения истекло.');
    }
    if (response.status === 404 && 'code' in entry) {
      throw new DuelInviteError('Сервер пока не поддерживает прямые приглашения.');
    }
    if (response.status === 410 && 'id' in entry) {
      const problem = await response.text();
      if (problem && (JSON.parse(problem) as { error?: string }).error === 'return_expired') {
        throw new DuelInviteError('Время переподключения истекло.');
      }
    }
    if (response.status === 400 || response.status === 410) throw new DuelInviteError(invalidDuelInvite);
    this.checkResponse(response, 'Не удалось открыть дуэль.');

    const data = await response.json() as (Seat | { battle_id?: string; seat?: Seat }) & { outcome?: string };
    if (typeof data.outcome === 'string') return { outcome: data.outcome };
    const battleId = 'id' in entry ? entry.id : 'battle_id' in data ? data.battle_id : undefined;
    const seat = 'roomId' in data ? data : data.seat;
    if (!battleId || !duelIdPattern.test(battleId) || !seat) throw new DuelInviteError('Не удалось получить место в поединке.');
    const { connectCreatorDuel } = await import('./battle-client');
    return { battleId, network: await connectCreatorDuel(this.apiUrl, seat, signal) };
  }

  async progress(): Promise<{ rank: number | null; xp: number; coins: number }> {
    const response = await this.request('/api/player', { signal: AbortSignal.timeout(8000) });
    this.checkResponse(response, 'Не удалось обновить профиль.');
    return response.json();
  }

  async resume(): Promise<string | null> {
    const query = new URLSearchParams();
    try { query.set('last', localStorage.getItem(this.lastBattleKey) ?? ''); } catch { /* Storage unavailable. */ }
    const response = await this.request('/api/duel-invites/resume?' + query, { signal: AbortSignal.timeout(8000) });
    this.checkResponse(response, 'Не удалось загрузить список дуэлей.');
    return (await response.json()).battle_id;
  }

  get prepared() {
    const invite = this.draft?.prepared;
    return invite && invite.expiresAt > performance.now() ? invite : undefined;
  }

  forgetPrepared(invite: PreparedInvite) {
    if (this.draft?.prepared === invite) this.draft = undefined;
  }

  prepare(signal: AbortSignal) {
    if (this.preparation) return this.preparation;
    if (this.prepared) return Promise.resolve(this.prepared);
    if (!this.draft || this.draft.prepared ||
        performance.now() - this.draft.createdAt >= duelConfig.unstartedDuelTimeoutHours * 3600000) {
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      const code = 'duel_' + Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
      this.draft = { code, createdAt: performance.now() };
    }
    const draft = this.draft;
    this.preparation = this.register(draft.code, signal).then(invite => {
      draft.prepared = invite;
      return invite;
    }).finally(() => { this.preparation = undefined; });
    return this.preparation;
  }

  private async register(code: string, signal: AbortSignal): Promise<PreparedInvite> {
    const offline = 'Подключитесь к интернету, чтобы создать приглашение.';
    if (!navigator.onLine) throw new DuelInviteError(offline);
    const post = async () => {
      signal.throwIfAborted();
      const timeout = AbortSignal.timeout(8000);
      try {
        return await this.request('/api/duel-invites', {
          method: 'POST', code, signal: AbortSignal.any([signal, timeout]),
        });
      } catch (error) {
        signal.throwIfAborted();
        if (!navigator.onLine) throw new DuelInviteError(offline);
        if (timeout.aborted) throw new DuelInviteError('Сервер не ответил вовремя. Попробуйте ещё раз.');
        throw error;
      }
    };
    let startedAt = performance.now();
    const response = await post().then(first => {
      if (first.status === 502 || first.status === 504) throw new DuelInviteError('Ответ сервера потерян.');
      return first;
    }).catch(() => {
      // The first response can be lost after COMMIT. Retry with exactly the same code.
      signal.throwIfAborted();
      if (!navigator.onLine) throw new DuelInviteError(offline);
      startedAt = performance.now();
      return post();
    });
    if (response.status === 409 || response.status === 410) {
      this.draft = undefined;
      throw new DuelInviteError('Подготовьте новое приглашение.');
    }
    this.checkResponse(response, 'Не удалось подготовить приглашение.');
    const { battle_id, expires_in_ms } = await response.json() as { battle_id?: string; expires_in_ms?: number };
    if (!battle_id || !duelIdPattern.test(battle_id) || typeof expires_in_ms !== 'number' || !Number.isFinite(expires_in_ms)) {
      throw new DuelInviteError('Сервер пока не поддерживает прямые приглашения.');
    }
    const expiresAt = startedAt + expires_in_ms;
    if (expiresAt <= performance.now()) {
      this.draft = undefined;
      throw new DuelInviteError(invalidDuelInvite);
    }
    return { code, expiresAt };
  }
}
