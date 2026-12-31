import { postInternal } from '../shared/backend/internal-http';
import {
  attemptStates, type AttemptState, type BattleAttempt, type DuelOperation, type SeatRequest, type SeatResult,
} from '../shared/backend/game-control-types';

export class GameUnavailableError extends Error {}

export function createGameClient(origin: string, secret: string) {
  async function call<T>(path: string, payload: object, timeout = 5000) {
    try {
      return await postInternal<T>(origin, path, secret, payload, timeout);
    } catch {
      throw new GameUnavailableError();
    }
  }

  async function inspectAttempts(attempts: readonly BattleAttempt[], timeout?: number) {
    const states = await call<AttemptState[]>('/internal/duels/attempts', { attempts }, timeout);
    if (!Array.isArray(states) || states.length !== attempts.length || !states.every(state => attemptStates.includes(state))) {
      throw new GameUnavailableError();
    }
    return states;
  }

  return {
    async reserve(request: SeatRequest): Promise<SeatResult> {
      const result = await call<SeatResult>('/internal/duels/seat', request);
      if (result && typeof result === 'object' && ('seat' in result || 'error' in result)) return result;
      throw new GameUnavailableError();
    },
    async canReturn(request: DuelOperation) {
      const result = await call<{ allowed: boolean }>('/internal/duels/resume', request);
      if (typeof result?.allowed !== 'boolean') throw new GameUnavailableError();
      return result.allowed;
    },
    async surrender(request: DuelOperation) {
      await call('/internal/duels/surrender', request, 15_000);
    },
    inspectAttempts,
    async checkAttempt({ id, attemptId, processId }: BattleAttempt, expected: 'ready' | 'canceling' | 'finishing' | 'interrupting') {
      // The room only reads memory. Bound the wait while PostgreSQL holds row locks.
      const [state] = await inspectAttempts([{ id, attemptId, processId }], 1500);
      if (state === 'unknown') throw new GameUnavailableError();
      return state === expected;
    },
  };
}

export type GameClient = ReturnType<typeof createGameClient>;
