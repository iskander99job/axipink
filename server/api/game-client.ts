import { gameControlSecret, servicePort } from '../service-config';
import type { DuelOperation, SeatRequest, SeatResult } from '../game-control-types';

export class GameUnavailableError extends Error {}

export function createGameClient() {
  const address = process.env.GAME_INTERNAL_URL || `http://127.0.0.1:${servicePort('GAME_INTERNAL_PORT', 2568)}`;
  const url = URL.parse(address);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
    throw Error('GAME_INTERNAL_URL должен содержать внутренний HTTP(S)-адрес без пути и параметров.');
  }
  const origin = url.origin;
  const headers = { Authorization: `Bearer ${gameControlSecret()}`, 'Content-Type': 'application/json' };

  async function call(path: string, payload: DuelOperation, timeout: number) {
    try {
      const response = await fetch(new URL(path, origin), {
        method: 'POST', headers, body: JSON.stringify(payload), redirect: 'error',
        signal: AbortSignal.timeout(timeout),
      });
      if (!response.ok) throw new GameUnavailableError();
      return response.status === 204 ? undefined : await response.json();
    } catch {
      throw new GameUnavailableError();
    }
  }

  return {
    async reserve(request: SeatRequest): Promise<SeatResult> {
      const result = await call('/internal/duels/seat', request, 5000);
      if (result && typeof result === 'object' && ('seat' in result || 'error' in result)) {
        return result as SeatResult;
      }
      throw new GameUnavailableError();
    },
    async canReturn(request: DuelOperation) {
      const result = await call('/internal/duels/resume', request, 5000);
      if (result && typeof result === 'object' && 'allowed' in result && typeof result.allowed === 'boolean') {
        return result.allowed;
      }
      throw new GameUnavailableError();
    },
    async surrender(request: DuelOperation) {
      await call('/internal/duels/surrender', request, 15_000);
    },
  };
}

export type GameClient = ReturnType<typeof createGameClient>;
