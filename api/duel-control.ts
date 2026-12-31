import type { Pool } from 'pg';
import { duelConfig, interruptedDuel } from '../shared/game/network/duel-config';
import { saveDuelResult } from './db/duel-storage';
import { attemptBatchLimit, attemptProperties, proofSchema, uuidSchema } from '../shared/backend/internal-schema';
import type { FastifyInstance } from 'fastify';
import { playedFinishReasons } from '../shared/backend/game-control-types';
import type { BattleAttempt, FinishRequest, GameIdentity, PlayedDuelResult, StartRequest } from '../shared/backend/game-control-types';
import { databaseErrorCode } from './db/database';
import { cancelDuelStart, loadCreatorDuel, loadDuelArsenal, startDuel } from './duel-data';
import { GameUnavailableError, SupersededGameError, type GameClient } from './game-client';

const identityProperties = { instanceId: uuidSchema, proof: proofSchema };

function bodySchema(properties: Record<string, object>) {
  return { body: { type: 'object', required: [...Object.keys(properties), ...Object.keys(identityProperties)],
    properties: { ...properties, ...identityProperties } } };
}

const arsenalSchema = { type: 'object', required: ['loadouts', 'teleportStock'], properties: {
  loadouts: { type: 'array', minItems: 2, maxItems: 2, items: {
    type: 'object', propertyNames: { enum: ['bazooka', 'grenade', 'teleport_grenade', 'shotgun', 'uzi'] },
    additionalProperties: { type: 'integer', minimum: 1 },
  } },
  teleportStock: { type: 'array', minItems: 2, maxItems: 2, items: { type: 'integer', minimum: 0 } },
} };

function resultFor({ reason, winnerSlot }: FinishRequest): PlayedDuelResult | undefined {
  const { rewards } = duelConfig;
  if (winnerSlot === null) {
    if (reason === 'both_reconnect_timeout') return { winnerSlot };
    if (reason === 'draw') return { winnerSlot, rewards: [rewards.draw, rewards.draw] };
    return;
  }
  if (reason === 'draw' || reason === 'both_reconnect_timeout') return;
  const loser = reason === 'victory' ? rewards.loser : rewards.surrender;
  return { winnerSlot, rewards: winnerSlot === 0 ? [rewards.winner, loser] : [loser, rewards.winner] };
}

export function registerDuelControl(control: FastifyInstance, pool: Pool, game: GameClient) {
  function authorizeAttempt(body: GameIdentity & BattleAttempt) {
    const { id, attemptId, processId } = body;
    return game.authorize(body, { id, attemptId, processId });
  }

  control.post<{ Body: GameIdentity & { id: string } }>('/duels/open', {
    schema: bodySchema({ id: uuidSchema }),
  }, async ({ body }, reply) => {
    await game.authorize(body);
    const duel = await loadCreatorDuel(pool, body.id);
    return duel ?? reply.code(410).send();
  });

  control.post<{ Body: GameIdentity & { id: string } }>('/duels/arsenal', {
    schema: bodySchema({ id: uuidSchema }),
  }, async ({ body }) => {
    await game.authorize(body);
    return loadDuelArsenal(pool, body.id);
  });

  control.post<{ Body: GameIdentity & StartRequest }>('/duels/start', {
    schema: bodySchema({ ...attemptProperties, arsenal: arsenalSchema }),
  }, async ({ body }) => {
    const { assertCurrent, canStart } = await authorizeAttempt(body);
    if (!canStart) return { busy: [] };
    return startDuel(pool, body, assertCurrent);
  });

  control.post<{ Body: GameIdentity & BattleAttempt }>('/duels/cancel-start', {
    schema: bodySchema(attemptProperties),
  }, async ({ body }, reply) => {
    const { assertCurrent, canCancel } = await authorizeAttempt(body);
    if (!canCancel) return reply.code(409).send();
    if (!await cancelDuelStart(pool, body, assertCurrent)) return reply.code(409).send();
    return reply.code(204).send();
  });

  control.post<{ Body: GameIdentity & FinishRequest }>('/duels/finish', {
    schema: bodySchema({ ...attemptProperties, reason: { enum: playedFinishReasons },
      winnerSlot: { type: ['integer', 'null'], enum: [0, 1, null] } }),
  }, async ({ body }, reply) => {
    const result = resultFor(body);
    if (!result) return reply.code(400).send();
    let committing = false;
    try {
      const { assertCurrent } = await authorizeAttempt(body);
      const status = await saveDuelResult(pool, body, body.reason, result, () => {
        assertCurrent();
        committing = true;
      });
      return status === 'confirmed' ? { result } : reply.code(409).send();
    } catch (error) {
      console.error(`Ошибка сохранения итога боя (${databaseErrorCode(error)}).`);
      // A failure before COMMIT rules out a write by this request.
      return reply.code(committing ? 500 : 409).send();
    }
  });

  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let closing = false;
  async function reconcile() {
    const { rows } = await pool.query<BattleAttempt>(
      'SELECT battle_id AS id, start_attempt_id AS "attemptId", process_id AS "processId" FROM active_battles ORDER BY battle_id',
    );
    for (let offset = 0; offset < rows.length && !closing; offset += attemptBatchLimit) {
      const batch = rows.slice(offset, offset + attemptBatchLimit);
      const { live, assertCurrent } = await game.inspectAttempts(batch);
      for (const [index, attempt] of batch.entries()) {
        if (closing) return;
        if (live[index]) continue;
        await saveDuelResult(pool, attempt, interruptedDuel, { kind: interruptedDuel, winnerSlot: null }, assertCurrent);
      }
    }
  }

  function runReconciliation() {
    running ??= reconcile().catch(error => {
      if (error instanceof GameUnavailableError || error instanceof SupersededGameError) return;
      console.error(`Ошибка сверки активных боёв (${databaseErrorCode(error)}).`);
    }).finally(() => { running = undefined; });
  }

  control.server.once('listening', () => {
    runReconciliation();
    timer = setInterval(runReconciliation, 30_000).unref();
  });
  control.addHook('onClose', async () => {
    closing = true;
    clearInterval(timer);
    await running;
  });
}
