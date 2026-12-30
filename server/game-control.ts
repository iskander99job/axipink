import { createHash, timingSafeEqual } from 'node:crypto';
import Fastify from 'fastify';
import type { Pool } from 'pg';
import { duelIdPattern } from '../src/network/duel-config';
import { canReturn, interruptFailedSaves, reserveCreatorRoom, surrenderCreatorDuel } from './creator-duel';
import { databaseErrorCode } from './db/database';
import type { DuelOperation, SeatRequest } from './game-control-types';

const operationProperties = {
  id: { type: 'string', pattern: duelIdPattern.source },
  slot: { type: 'integer', enum: [0, 1] },
};
const operationSchema = { type: 'object', required: ['id', 'slot'], properties: operationProperties };

export function createGameControl(pool: Pool, secret: string) {
  const control = Fastify({ logger: false, bodyLimit: 4096, requestTimeout: 5000, connectionTimeout: 20_000 });
  const expected = createHash('sha256').update(`Bearer ${secret}`).digest();
  control.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const actual = createHash('sha256').update(request.headers.authorization ?? '').digest();
    if (!timingSafeEqual(expected, actual)) return reply.code(401).send();
  });
  control.setErrorHandler((error, _request, reply) => {
    if (error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number' &&
        error.statusCode >= 400 && error.statusCode < 500) {
      return reply.code(error.statusCode).send();
    }
    console.error(`Ошибка внутреннего вызова игрового сервера (${databaseErrorCode(error)}).`);
    return reply.code(500).send();
  });

  control.post<{ Body: SeatRequest }>('/internal/duels/seat', {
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

  control.post<{ Body: DuelOperation }>('/internal/duels/resume', { schema: { body: operationSchema } },
    request => ({ allowed: canReturn(request.body.id, request.body.slot) }));

  control.post<{ Body: DuelOperation }>('/internal/duels/surrender', { schema: { body: operationSchema } },
    async (request, reply) => {
      await surrenderCreatorDuel(request.body.id, request.body.slot);
      await interruptFailedSaves(pool);
      return reply.code(204).send();
    });

  return control;
}
