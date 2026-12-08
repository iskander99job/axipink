import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { duelConfig } from '../../src/network/duel-config';

async function hasCapacity(db: Pool | PoolClient, player: string) {
  const { rows } = await db.query(
    'SELECT count(*) < $2::integer AS available FROM duel_invites WHERE creator_id = $1 AND expires_at > now()',
    [player, duelConfig.maxPendingInvitesPerPlayer],
  );
  return rows[0].available as boolean;
}

export function registerDuelInvites(api: FastifyInstance, pool: Pool) {
  api.get('/api/duel-invites/capacity', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!api.jwt) return reply.code(503).send();
    const { sub } = await request.jwtVerify<{ sub: string }>();
    const { rows: [player] } = await pool.query('SELECT banned FROM players WHERE id = $1', [sub]);
    if (!player || player.banned) return reply.code(403).send();
    return { available: await hasCapacity(pool, sub) };
  });

  api.post<{ Body: { code: string } }>('/api/duel-invites', async (request, reply) => {
    if (!api.jwt) return reply.code(503).send();
    const { sub } = await request.jwtVerify<{ sub: string }>();
    const code = request.body?.code;
    if (typeof code !== 'string' || !/^duel_[0-9a-f]{32}$/.test(code)) return reply.code(400).send();
    const db = await pool.connect();
    let committed = false;
    try {
      await db.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      const { rows: [player] } = await db.query('SELECT banned FROM players WHERE id = $1 FOR UPDATE', [sub]);
      if (!player || player.banned) return reply.code(403).send();
      const { rows: [existing] } = await db.query(
        'SELECT battle_id FROM duel_invites WHERE creator_id = $1 AND code = $2', [sub, code],
      );
      if (existing) return existing;
      if (!await hasCapacity(db, sub)) return reply.code(409).send({ error: 'limit' });
      const { rows: [invite] } = await db.query(
        `INSERT INTO duel_invites (creator_id, code, expires_at)
         VALUES ($1, $2, now() + make_interval(hours => $3))
         ON CONFLICT (code) DO NOTHING RETURNING battle_id`,
        [sub, code, duelConfig.unstartedDuelTimeoutHours],
      );
      if (!invite) return reply.code(409).send({ error: 'code_conflict' });
      await db.query('COMMIT');
      committed = true;
      return reply.code(201).send(invite);
    } finally {
      try {
        if (!committed) await db.query('ROLLBACK');
      } catch (error) {
        db.release(true);
        throw error;
      }
      db.release();
    }
  });
}
