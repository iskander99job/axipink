import type { Pool } from 'pg';
import { duelConfig, interruptedDuel } from '../shared/game/network/duel-config';
import { saveDuelResult } from './db/duel-storage';
import { attemptBatchLimit, attemptProperties, proofSchema, uuidSchema } from '../shared/backend/internal-schema';
import { createInternalListener } from '../shared/backend/internal-http';
import { playedFinishReasons, preparationModes } from '../shared/backend/game-control-types';
import type { BattleAttempt, FinishRequest, GameIdentity, PlayedDuelResult, PreparationRequest, StartRequest } from '../shared/backend/game-control-types';
import { databaseErrorCode } from './db/database';
import { cancelDuelStart, loadCreatorDuel, prepareDuel, startDuel } from './duel-data';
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

export function createDuelControl(pool: Pool, game: GameClient, secret: string) {
  const control = createInternalListener(secret);

  control.post<{ Body: GameIdentity & { id: string } }>('/internal/duels/open', {
    schema: bodySchema({ id: uuidSchema }),
  }, async ({ body }, reply) => {
    await game.authorize(body);
    const duel = await loadCreatorDuel(pool, body.id);
    return duel ?? reply.code(410).send();
  });

  control.post<{ Body: GameIdentity & PreparationRequest }>('/internal/duels/prepare', {
    schema: bodySchema({ id: uuidSchema, mode: { enum: preparationModes } }),
  }, async ({ body }) => {
    await game.authorize(body);
    return prepareDuel(pool, body);
  });

  control.post<{ Body: GameIdentity & StartRequest }>('/internal/duels/start', {
    schema: bodySchema({ ...attemptProperties, arsenal: arsenalSchema }),
  }, async ({ body }) => {
    const { id, attemptId } = body;
    const { assertCurrent, canStart } = await game.authorize(body, { id, attemptId });
    if (!canStart) return { busy: [] };
    return startDuel(pool, body, assertCurrent);
  });

  control.post<{ Body: GameIdentity & BattleAttempt }>('/internal/duels/cancel-start', {
    schema: bodySchema(attemptProperties),
  }, async ({ body }, reply) => {
    const { id, attemptId } = body;
    const { assertCurrent, canCancel } = await game.authorize(body, { id, attemptId });
    if (!canCancel) return reply.code(409).send();
    await cancelDuelStart(pool, { id, attemptId }, assertCurrent);
    return reply.code(204).send();
  });

  control.post<{ Body: GameIdentity & FinishRequest }>('/internal/duels/finish', {
    schema: bodySchema({ ...attemptProperties, reason: { enum: playedFinishReasons },
      winnerSlot: { type: ['integer', 'null'], enum: [0, 1, null] } }),
  }, async ({ body }, reply) => {
    const result = resultFor(body);
    if (!result) return reply.code(400).send();
    let committing = false;
    try {
      const { assertCurrent } = await game.authorize(body);
      const status = await saveDuelResult(pool, body.id, body.reason, result, body.attemptId, () => {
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
      'SELECT battle_id AS id, start_attempt_id AS "attemptId" FROM active_battles ORDER BY battle_id',
    );
    for (let offset = 0; offset < rows.length && !closing; offset += attemptBatchLimit) {
      const batch = rows.slice(offset, offset + attemptBatchLimit);
      const { live, assertCurrent } = await game.inspectAttempts(batch);
      for (const [index, { id, attemptId }] of batch.entries()) {
        if (closing) return;
        if (live[index]) continue;
        await saveDuelResult(pool, id, interruptedDuel, { kind: interruptedDuel, winnerSlot: null }, attemptId, assertCurrent);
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
  return control;
}
