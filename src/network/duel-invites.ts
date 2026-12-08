import { duelConfig } from './duel-config';

export const inviteLimitMessage = `Достигнут лимит приглашений: ${duelConfig.maxPendingInvitesPerPlayer}. Дождитесь освобождения места.`;

export class DuelInvites {
  private readonly prefix: string;
  private readonly inFlight = new Map<string, Promise<void>>();

  constructor(private readonly apiUrl: string, private readonly headers: Headers, playerId: string) {
    this.prefix = `duel-invite:${apiUrl}:${playerId}:`;
  }

  async checkCapacity() {
    const response = await fetch(new URL('/api/duel-invites/capacity', this.apiUrl), {
      headers: this.headers, cache: 'no-store', signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw Error('Не удалось проверить приглашения. Откройте игру заново или попробуйте позже.');
    if (!(await response.json()).available) throw Error(inviteLimitMessage);
  }

  async recordShared(code: string) {
    // MAX has confirmed delivery. Keep the same code across retries and restarts.
    try { localStorage.setItem(this.prefix + code, String(Date.now())); } catch { /* Still try the API. */ }
    await this.submit(code);
  }

  async retryPending() {
    let keys: string[];
    try { keys = Object.keys(localStorage).filter(key => key.startsWith(this.prefix)); } catch { return; }
    for (const key of keys) {
      const age = Date.now() - Number(localStorage.getItem(key));
      if (age >= duelConfig.unstartedDuelTimeoutHours * 3600000) localStorage.removeItem(key);
      else await this.submit(key.slice(this.prefix.length));
    }
  }

  private submit(code: string) {
    const pending = this.inFlight.get(code);
    if (pending) return pending;
    const task = this.post(code).finally(() => this.inFlight.delete(code));
    this.inFlight.set(code, task);
    return task;
  }

  private async post(code: string) {
    const headers = new Headers(this.headers);
    headers.set('Content-Type', 'application/json');
    const response = await fetch(new URL('/api/duel-invites', this.apiUrl), {
      method: 'POST', headers, body: JSON.stringify({ code }), signal: AbortSignal.timeout(8000),
    });
    if (response.ok || response.status === 409) {
      try { localStorage.removeItem(this.prefix + code); } catch { /* Storage may be unavailable. */ }
    }
    if (response.status === 409) {
      const { error } = await response.json();
      throw Error(error === 'limit' ? inviteLimitMessage : 'Код приглашения уже занят. Создайте новое приглашение.');
    }
    if (!response.ok) throw Error('Не удалось сохранить отправленное приглашение. Повторите вход в игру.');
  }
}
