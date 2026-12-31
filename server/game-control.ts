import { timingSafeEqual } from 'node:crypto';
import { matchMaker } from '@colyseus/core';
import {
  canCancelBattleAttempt, canReturn, canStartBattleAttempt, inspectBattleAttempts, reserveCreatorRoom, surrenderCreatorDuel,
} from './creator-duel';
import { attemptBatchLimit, attemptSchema, proofSchema, uuidSchema } from '../shared/backend/internal-schema';
import type { FastifyInstance } from 'fastify';
import type { BattleAttempt, DuelOperation, GameIdentity, SeatRequest } from '../shared/backend/game-control-types';

const operationProperties = {
  id: uuidSchema,
  slot: { type: 'integer', enum: [0, 1] },
};
const operationSchema = { type: 'object', required: ['id', 'slot'], properties: operationProperties };

export function registerGameControl(control: FastifyInstance, identity: GameIdentity, ready: () => boolean) {
  const proof = Buffer.from(identity.proof, 'hex');
  control.addHook('onRequest', async (_request, reply) => {
    if (!ready()) return reply.code(503).send();
  });

  control.post<{ Body: { claim?: GameIdentity; attempt?: BattleAttempt } }>('/instance', {
    schema: { body: { type: 'object', properties: {
      claim: { type: 'object', required: ['instanceId', 'proof'], properties: {
        instanceId: uuidSchema, proof: proofSchema,
      } },
      attempt: attemptSchema,
    } } },
  }, ({ body: { claim, attempt } }) => {
    const accepted = claim?.instanceId === identity.instanceId && timingSafeEqual(proof, Buffer.from(claim.proof, 'hex')) &&
      (!attempt || attempt.processId === matchMaker.processId);
    return {
      instanceId: identity.instanceId,
      accepted,
      canStart: accepted && attempt && canStartBattleAttempt(attempt),
      canCancel: accepted && attempt && canCancelBattleAttempt(attempt),
    };
  });

  control.post<{ Body: { attempts: BattleAttempt[] } }>('/duels/attempts', {
    bodyLimit: 5 * 1024, // 32 attempts with 32-character process IDs take 4622 bytes.
    schema: { body: { type: 'object', required: ['attempts'], properties: {
      attempts: { type: 'array', maxItems: attemptBatchLimit, items: attemptSchema },
    } } },
  }, async ({ body: { attempts } }) => ({ instanceId: identity.instanceId, live: await inspectBattleAttempts(attempts) }));

  control.post<{ Body: SeatRequest }>('/duels/seat', {
    bodyLimit: 32_768,
    schema: { body: {
      type: 'object', required: ['id', 'slot', 'started', 'profile'],
      properties: {
        ...operationProperties,
        started: { type: 'boolean' },
        profile: { type: 'object', required: ['name'], properties: {
          name: { type: 'string' },
          xp: { type: 'number' },
          avatarUrl: { type: 'string' },
          appearance: { type: 'object', required: ['fighterKey', 'skin'], properties: {
            fighterKey: { type: 'string' }, skin: { type: 'integer' },
          } },
        } },
      },
    } },
  }, request => reserveCreatorRoom(request.body));

  control.post<{ Body: DuelOperation }>('/duels/resume', { schema: { body: operationSchema } },
    async request => ({ allowed: await canReturn(request.body.id, request.body.slot) }));

  control.post<{ Body: DuelOperation }>('/duels/surrender', { schema: { body: operationSchema } },
    async (request, reply) => {
      await surrenderCreatorDuel(request.body.id, request.body.slot);
      return reply.code(204).send();
    });
}
