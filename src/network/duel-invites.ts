import { DuelAlreadyOpenError, duelIdPattern, interruptedDuel, invalidDuelInvite } from './duel-config';
import type { BattleClient, connectCreatorDuel } from './battle-client';
import type { GameApiRequest } from './game-api';

type Seat = Parameters<typeof connectCreatorDuel>[1];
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
    private readonly send: GameApiRequest) {
    this.lastBattleKey = `last-duel-invite:${apiUrl}:${playerId}:`;
  }

  rememberBattle(id?: string) {
    try {
      if (id) localStorage.setItem(this.lastBattleKey, id);
      else localStorage.removeItem(this.lastBattleKey);
    } catch { /* Storage may be unavailable. */ }
  }

  private request(path: string, options: { signal?: AbortSignal; method?: 'POST'; code?: string } = {}) {
    const headers = new Headers(this.headers);
    if (options.code) headers.set('Content-Type', 'application/json');
    const accountChecked = path === '/api/player' ||
      (options.method === 'POST' && (path === '/api/duel-invites' || path === '/api/duel-invites/open'));
    return this.send(path, {
      method: options.method, signal: options.signal, timeoutMs: options.signal ? 60000 : undefined,
      headers, cache: 'no-store', accountCheck: accountChecked ? 'duel-account' : undefined,
      body: options.code ? JSON.stringify({ code: options.code }) : undefined,
    });
  }

  private checkResponse(response: Response, fallback: string) {
    if (response.ok) return;
    if (response.status === 401) throw new DuelInviteError('Сессия MAX истекла. Откройте игру заново через MAX.');
    if (response.status === 403) throw new DuelInviteError('Аккаунту недоступны онлайн-поединки.');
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

    const data = await response.json() as (Seat | { battle_id?: string; seat?: Seat }) & { outcome?: string; kind?: string };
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
    return { battleId, network: await connectCreatorDuel(this.apiUrl, seat, signal) };
  }

  async progress(): Promise<PlayerProgress> {
    const response = await this.request('/api/player');
    this.checkResponse(response, 'Не удалось обновить профиль.');
    return response.json();
  }

  async resume(): Promise<string | null> {
    const query = new URLSearchParams();
    try { query.set('last', localStorage.getItem(this.lastBattleKey) ?? ''); } catch { /* Storage unavailable. */ }
    const response = await this.request('/api/duel-invites/resume?' + query);
    this.checkResponse(response, 'Не удалось загрузить список дуэлей.');
    return (await response.json()).battle_id;
  }

  async registerShared(code: string): Promise<string> {
    const response = await this.request('/api/duel-invites', { method: 'POST', code });
    this.checkResponse(response, 'Сервер отклонил регистрацию.');
    const { battle_id } = await response.json() as { battle_id?: string };
    if (!battle_id || !duelIdPattern.test(battle_id)) throw new DuelInviteError('Сервер не подтвердил регистрацию.');
    return battle_id;
  }
}
