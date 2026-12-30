import { duelIdPattern } from '../shared/game/network/duel-config';
import { gameControlSecret, servicePort } from '../shared/backend/service-config';
import { internalOrigin, postInternal } from '../shared/backend/internal-http';
import type { BattleAttempt, DuelOperation, GameIdentity, SeatRequest, SeatResult } from '../shared/backend/game-control-types';

export class GameUnavailableError extends Error {}

export class SupersededGameError extends Error {
  readonly statusCode = 409;
}

export function createGameClient() {
  const origin = internalOrigin('GAME_INTERNAL_URL', `http://127.0.0.1:${servicePort('GAME_INTERNAL_PORT', 2568)}`);
  const secret = gameControlSecret();
  async function call<T>(path: string, payload: object, timeout = 5000) {
    try {
      return await postInternal<T>(origin, path, secret, payload, timeout);
    } catch {
      throw new GameUnavailableError();
    }
  }

  let sequence = 0;
  let observed = 0;
  let currentInstance: string | undefined;
  async function instance(claim?: GameIdentity, attempt?: BattleAttempt) {
    const order = ++sequence;
    const response = await call<{ instanceId: string; accepted: boolean; canStart?: boolean; canCancel?: boolean }>(
      '/internal/instance', claim ? { claim: { instanceId: claim.instanceId, proof: claim.proof }, attempt } : {}, 1500);
    if (!response || !duelIdPattern.test(response.instanceId) || typeof response.accepted !== 'boolean') {
      throw new GameUnavailableError();
    }
    if (order < observed && currentInstance !== response.instanceId) throw new SupersededGameError();
    observed = Math.max(observed, order);
    currentInstance = response.instanceId;
    return response;
  }

  function fence(instanceId: string) {
    return () => {
      if (currentInstance !== instanceId) throw new SupersededGameError();
    };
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
    async authorize(claim: GameIdentity, attempt?: BattleAttempt) {
      const response = await instance(claim, attempt);
      if (response.instanceId !== claim.instanceId || !response.accepted) throw new SupersededGameError();
      return {
        assertCurrent: fence(claim.instanceId),
        canStart: response.canStart === true,
        canCancel: response.canCancel === true,
      };
    },
    async inspectAttempts(attempts: readonly BattleAttempt[]) {
      const response = await call<{ instanceId: string; live: boolean[] }>('/internal/duels/attempts', { attempts });
      if (!response || typeof response.instanceId !== 'string' || !Array.isArray(response.live) ||
          response.live.length !== attempts.length || !response.live.every(live => typeof live === 'boolean')) {
        throw new GameUnavailableError();
      }
      // A response from a previous listener must never authorize cleanup.
      const current = await instance();
      if (current.instanceId !== response.instanceId) throw new SupersededGameError();
      return { live: response.live, assertCurrent: fence(current.instanceId) };
    },
  };
}

export type GameClient = ReturnType<typeof createGameClient>;
