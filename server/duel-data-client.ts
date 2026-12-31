import { postInternal } from '../shared/backend/internal-http';
import type { DuelResult } from '../shared/game/network/duel-config';
import type {
  ArsenalResult, BattleAttempt, FinishRequest, RoomData, StartRequest, StartResult,
} from '../shared/backend/game-control-types';

export function createDuelDataClient(origin: string, secret: string) {
  function call<T>(path: string, payload: object) {
    return postInternal<T>(origin, `/internal/duels/${path}`, secret, payload, 5000);
  }
  return {
    open: (id: string) => call<RoomData>('open', { id }),
    arsenal: (id: string) => call<ArsenalResult>('arsenal', { id }),
    start: (request: StartRequest) => call<StartResult>('start', request),
    cancelStart: (attempt: BattleAttempt) => call<void>('cancel-start', attempt),
    finish: (request: FinishRequest) => call<{ result: DuelResult }>('finish', request),
  };
}

export type DuelDataClient = ReturnType<typeof createDuelDataClient>;
