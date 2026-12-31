import { DuelAlreadyOpenError, duelIdPattern, interruptedDuel, invalidDuelInvite } from '../../shared/game/network/duel-config';
import type { DuelSeat } from '../../shared/api/duel-seat';
import type { BattleClient } from './battle-client';

export type DuelEntry = { code: string } | { id: string };
export interface PlayerProgress {
  rank: number | null;
  xp: number;
  coins: number;
  maxHp: number;
  rankMinXp?: number | null;
  nextRankXp?: number | null;
}
type OpenedDuel = { current: string } | { kind: typeof interruptedDuel } | { outcome: string } | { battleId: string; network: BattleClient };

export class DuelInviteError extends Error {}
export class InvalidDuelInviteError extends DuelInviteError {}

export class DuelInvites {
  private readonly lastBattleKey: string;

  constructor(private readonly apiUrl: string, private readonly headers: Headers, playerId: string,
    private readonly authorizationLost: (status: 401 | 403, blocked?: boolean) => void,
    private readonly sessionSignal: AbortSignal,
    private readonly gameUrl = import.meta.env.CLIENT_GAME_SERVER_URL?.trim() || new URL(apiUrl).origin) {
    this.lastBattleKey = `last-duel-invite:${apiUrl}:${playerId}:`;
  }

  rememberBattle(id?: string) {
    try {
      if (id) localStorage.setItem(this.lastBattleKey, id);
      else localStorage.removeItem(this.lastBattleKey);
    } catch { /* Storage may be unavailable. */ }
  }

  private async request(path: string, options: { signal: AbortSignal; method?: 'POST'; code?: string }) {
    this.sessionSignal.throwIfAborted();
    const headers = new Headers(this.headers);
    if (options.code) headers.set('Content-Type', 'application/json');
    let response: Response;
    try {
      response = await fetch(new URL(path, this.apiUrl), {
        method: options.method, signal: AbortSignal.any([options.signal, this.sessionSignal]), headers, cache: 'no-store',
        body: options.code ? JSON.stringify({ code: options.code }) : undefined,
      });
    } catch {
      throw new DuelInviteError('Не удалось связаться с сервером поединков. Проверьте соединение.');
    }
    const accountChecked = path === '/api/player' ||
      (options.method === 'POST' && (path === '/api/duel-invites' || path === '/api/duel-invites/open'));
    this.sessionSignal.throwIfAborted();
    if (response.status === 401) this.authorizationLost(401);
    if (response.status === 403 && accountChecked) {
      const problem = await response.clone().json().catch(() => null);
      this.sessionSignal.throwIfAborted();
      this.authorizationLost(403, problem?.error === 'banned');
    }
    if (response.status === 503) {
      const problem = await response.clone().json().catch(() => null);
      if (problem?.error === 'game_unavailable') throw new DuelInviteError('Игровой сервер временно недоступен');
    }
    return response;
  }

  private checkResponse(response: Response, fallback: string) {
    if (response.ok) return;
    if (response.status === 401) throw new DuelInviteError('Сессия MAX истекла. Откройте игру заново через MAX.');
    if (response.status === 403) throw new DuelInviteError('Аккаунту недоступны онлайн-поединки.');
    if (response.status >= 500) throw new DuelInviteError('Сервис поединков временно недоступен.');
    throw new DuelInviteError(fallback);
  }

  async open(entry: DuelEntry, signal: AbortSignal, confirmed?: (battleId?: string) => void): Promise<OpenedDuel> {
    if ('id' in entry && !duelIdPattern.test(entry.id)) throw new InvalidDuelInviteError(invalidDuelInvite);
    const response = await this.request('code' in entry ? '/api/duel-invites/open' : `/api/duel-invites/${entry.id}/seat`, {
      method: 'POST', signal, code: 'code' in entry ? entry.code : undefined,
    });
    if (response.status === 409) {
      const conflict = await response.json() as { current?: string; error?: string };
      if (conflict.current && duelIdPattern.test(conflict.current)) return { current: conflict.current };
      if (conflict.error === 'duel_already_open') throw new DuelAlreadyOpenError();
      if (conflict.error === 'seat_taken') throw new InvalidDuelInviteError('Место в поединке уже занято');
      if (conflict.error === 'return_expired') throw new InvalidDuelInviteError('Время переподключения истекло.');
    }
    if (response.status === 404 && 'code' in entry) {
      throw new DuelInviteError('Сервер пока не поддерживает прямые приглашения.');
    }
    if (response.status === 410 && 'id' in entry) {
      const problem = await response.text();
      if (problem && (JSON.parse(problem) as { error?: string }).error === 'return_expired') {
        throw new InvalidDuelInviteError('Время переподключения истекло.');
      }
    }
    if (response.status === 400 || response.status === 410) throw new InvalidDuelInviteError(invalidDuelInvite);
    if (response.status === 403 && 'id' in entry) throw new InvalidDuelInviteError('Нет доступа к этому поединку.');
    this.checkResponse(response, 'Не удалось открыть дуэль.');

    const data = await response.json() as (DuelSeat | { battle_id?: string; seat?: DuelSeat }) & { outcome?: string; kind?: string };
    if (data.kind === interruptedDuel) {
      confirmed?.();
      return { kind: interruptedDuel };
    }
    if (typeof data.outcome === 'string') {
      confirmed?.();
      return { outcome: data.outcome };
    }
    const battleId = 'id' in entry ? entry.id : 'battle_id' in data ? data.battle_id : undefined;
    const seat = 'roomId' in data ? data : data.seat;
    if (!battleId || !duelIdPattern.test(battleId) || !seat) throw new DuelInviteError('Не удалось получить место в поединке.');
    confirmed?.(battleId);
    const { connectCreatorDuel } = await import('./battle-client');
    return { battleId, network: await connectCreatorDuel(this.gameUrl, seat, signal) };
  }

  async surrender(id: string, signal: AbortSignal) {
    if (!duelIdPattern.test(id)) throw new InvalidDuelInviteError(invalidDuelInvite);
    const response = await this.request(`/api/duel-invites/${id}/surrender`, {
      method: 'POST', signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
    });
    const failure = 'Не удалось подтвердить завершение текущего боя. Проверьте поединок ещё раз.';
    this.checkResponse(response, failure);
    const saved = await response.json() as { battle_id?: string; outcome?: string };
    if (saved.battle_id !== id || !saved.outcome) throw new DuelInviteError(failure);
  }

  async progress(): Promise<PlayerProgress> {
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

  async createInvite(code: string): Promise<string> {
    const response = await this.request('/api/duel-invites', { method: 'POST', code, signal: AbortSignal.timeout(8000) });
    this.checkResponse(response, 'Сервер отклонил регистрацию.');
    const { battle_id } = await response.json() as { battle_id?: string };
    if (!battle_id || !duelIdPattern.test(battle_id)) throw new DuelInviteError('Сервер не подтвердил регистрацию.');
    return battle_id;
  }
}
