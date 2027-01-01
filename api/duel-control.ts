import type { Pool, QueryResult } from 'pg';
import { duelConfig, interruptedDuel, type DuelResult } from '../shared/game/network/duel-config';
import { saveDuelResult } from './db/duel-storage';
import { attemptBatchLimit, attemptProperties, uuidSchema } from '../shared/backend/internal-schema';
import type { FastifyInstance } from 'fastify';
import { finishReasons } from '../shared/backend/game-control-types';
import type { BattleAttempt, FinishRequest, StartRequest } from '../shared/backend/game-control-types';
import { databaseErrorCode } from './db/database';
import { cancelDuelStart, loadCreatorDuel, loadDuelArsenal, startDuel } from './duel-data';
import { GameUnavailableError, type GameClient } from './game-client';

function bodySchema(properties: Record<string, object>) {
  return { body: { type: 'object', required: Object.keys(properties), properties } };
}

const arsenalSchema = { type: 'object', required: ['loadouts', 'teleportStock'], properties: {
  loadouts: { type: 'array', minItems: 2, maxItems: 2, items: {
    type: 'object', propertyNames: { enum: ['bazooka', 'grenade', 'teleport_grenade', 'shotgun', 'uzi'] },
    additionalProperties: { type: 'integer', minimum: 1 },
  } },
  teleportStock: { type: 'array', minItems: 2, maxItems: 2, items: { type: 'integer', minimum: 0 } },
} };

function resultFor({ reason, winnerSlot }: FinishRequest): DuelResult | undefined {
  if (reason === interruptedDuel) return winnerSlot === null ? { kind: interruptedDuel, winnerSlot } : undefined;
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
  control.post<{ Body: { id: string } }>('/duels/open', {
    schema: bodySchema({ id: uuidSchema }),
  }, async ({ body }, reply) => {
    const duel = await loadCreatorDuel(pool, body.id);
    return duel ?? reply.code(410).send();
  });

  control.post<{ Body: { id: string } }>('/duels/arsenal', {
    schema: bodySchema({ id: uuidSchema }),
  }, ({ body }) => loadDuelArsenal(pool, body.id));

  control.post<{ Body: StartRequest }>('/duels/start', {
    schema: bodySchema({ ...attemptProperties, arsenal: arsenalSchema }),
  }, ({ body }) => startDuel(pool, body, () => game.checkAttempt(body, 'ready')));

  control.post<{ Body: BattleAttempt }>('/duels/cancel-start', {
    schema: bodySchema(attemptProperties),
  }, async ({ body }, reply) => {
    const canceled = await cancelDuelStart(pool, body, () => game.checkAttempt(body, 'canceling'));
    if (!canceled) return reply.code(409).send();
    return reply.code(204).send();
  });

  control.post<{ Body: FinishRequest }>('/duels/finish', {
    schema: bodySchema({ ...attemptProperties, reason: { enum: finishReasons },
      winnerSlot: { type: ['integer', 'null'], enum: [0, 1, null] } }),
  }, async ({ body }, reply) => {
    const result = resultFor(body);
    if (!result) return reply.code(400).send();
    let committing = false;
    try {
      const expected = result.kind === interruptedDuel ? 'interrupting' : 'finishing';
      const status = await saveDuelResult(pool, body, body.reason, result,
        () => game.checkAttempt(body, expected), () => { committing = true; });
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
  // A single observation can race Redis recovery. Only consecutive complete
  // passes may confirm the loss of the same battle, attempt and owner.
  let previousMissing = new Set<string>();
  async function reconcile() {
    const missing = new Set<string>();
    // Finished rows disappear between pages. Advance by primary key, without
    // holding a database connection while Colyseus checks the batch.
    let after: string | null = null;
    while (!closing) {
      const { rows: batch }: QueryResult<BattleAttempt> = await pool.query(
        `SELECT battle_id AS id, start_attempt_id AS "attemptId", process_id AS "processId"
         FROM active_battles WHERE $1::uuid IS NULL OR battle_id > $1
         ORDER BY battle_id LIMIT $2`, [after, attemptBatchLimit],
      );
      if (!batch.length || closing) break;
      const states = await game.inspectAttempts(batch);
      for (const [index, attempt] of batch.entries()) {
        if (closing) return;
        if (states[index] !== 'missing') continue;
        const key = [attempt.id, attempt.attemptId, attempt.processId].join(':');
        if (!previousMissing.has(key)) {
          missing.add(key);
          continue;
        }
        await saveDuelResult(pool, attempt, interruptedDuel, { kind: interruptedDuel, winnerSlot: null }, 'reconciled');
      }
      if (batch.length < attemptBatchLimit) break;
      after = batch[batch.length - 1].id;
    }
    previousMissing = missing;
  }

  function runReconciliation() {
    running = reconcile().catch(error => {
      previousMissing.clear();
      if (error instanceof GameUnavailableError) return;
      console.error(`Ошибка сверки активных боёв (${databaseErrorCode(error)}).`);
    }).finally(() => {
      if (!closing) timer = setTimeout(runReconciliation, 30_000).unref();
    });
  }

  control.server.once('listening', runReconciliation);
  control.addHook('onClose', async () => {
    closing = true;
    clearTimeout(timer);
    await running;
  });
}
