import { internalOrigin, postInternal } from '../shared/backend/internal-http';
import { servicePort } from '../shared/backend/service-config';
import type {
  BattleAttempt, FinishRequest, GameIdentity, PlayedDuelResult, PreparationRequest, PreparationResult, RoomData, StartRequest, StartResult,
} from '../shared/backend/game-control-types';

export function createDuelDataClient(secret: string, identity: GameIdentity) {
  const origin = internalOrigin('API_INTERNAL_URL', `http://127.0.0.1:${servicePort('API_INTERNAL_PORT', 3001)}`);
  function call<T>(path: string, payload: object) {
    return postInternal<T>(origin, `/internal/duels/${path}`, secret, { ...payload, ...identity }, 5000);
  }
  return {
    open: (id: string) => call<RoomData>('open', { id }),
    prepare: (request: PreparationRequest) => call<PreparationResult>('prepare', request),
    start: (request: StartRequest) => call<StartResult>('start', request),
    cancelStart: (attempt: BattleAttempt) => call<void>('cancel-start', attempt),
    finish: (request: FinishRequest) => call<{ result: PlayedDuelResult }>('finish', request),
  };
}

export type DuelDataClient = ReturnType<typeof createDuelDataClient>;
