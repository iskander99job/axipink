import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { duelConfig, rewardText } from '../../src/network/duel-config';

import { canReturn, reserveCreatorRoom } from '../creator-duel';

export function registerDuelInvites(api: FastifyInstance, pool: Pool) {
  // The API owns this timer so shutdown finishes cleanup before closing the pool.
  let timer: NodeJS.Timeout;
  let running: Promise<void> | undefined;
  function cleanExpired() {
    running ??= pool.query('DELETE FROM duel_invites WHERE started_at IS NULL AND expires_at <= now()')
      .then(() => {})
      .catch(error => console.error('Ошибка очистки просроченных приглашений', error))
      .finally(() => { running = undefined; });
    return running;
  }
  api.addHook('onReady', async () => {
    await cleanExpired();
    timer = setInterval(cleanExpired, 15 * 60_000);
    timer.unref();
  });
  api.addHook('onClose', async () => {
    clearInterval(timer);
    await running;
  });

  api.get('/api/duel-invites/accepted', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!api.jwt) return reply.code(503).send();
    const { sub } = await request.jwtVerify<{ sub: string }>();
    const { rows } = await pool.query(`SELECT i.battle_id AS id, p.nickname AS name
      FROM duel_invites i JOIN players p ON p.id=i.opponent_id
      WHERE i.creator_id=$1 AND i.started_at IS NULL AND i.expires_at>now()
      ORDER BY i.created_at DESC`, [sub]);
    return rows;
  });

  api.get<{ Querystring: { last?: string } }>('/api/duel-invites/resume', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!api.jwt) return reply.code(503).send();
    const { sub } = await request.jwtVerify<{ sub: string }>();
    const { rows } = await pool.query(
      `SELECT battle_id, battle_result AS result, CASE WHEN creator_id=$1 THEN 0 ELSE 1 END AS slot FROM duel_invites
       WHERE $1 IN (creator_id,opponent_id) AND started_at IS NOT NULL
       AND (battle_result IS NULL OR battle_id::text=$2)
       ORDER BY started_at DESC`, [sub, request.query.last ?? '']);
    return { battle_id: rows.find(row => canReturn(row.battle_id, row.slot))?.battle_id ?? rows.find(row => row.result)?.battle_id ?? null };
  });

  api.post<{ Params: { id: string } }>('/api/duel-invites/:id/seat', async (request, reply) => {
    if (!api.jwt) return reply.code(503).send();
    const { sub } = await request.jwtVerify<{ sub: string }>();
    const { id } = request.params;
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) return reply.code(400).send();
    const valid = await pool.query(`SELECT i.battle_result AS result,
      CASE WHEN p.id=i.creator_id THEN 0 ELSE 1 END AS slot FROM duel_invites i JOIN players p ON p.id IN (i.creator_id,i.opponent_id)
      WHERE i.battle_id=$1 AND p.id=$2 AND NOT p.banned AND (i.started_at IS NOT NULL OR i.expires_at>now())`, [id, sub]);
    if (!valid.rowCount) return reply.code(410).send();
    const { result, slot } = valid.rows[0];
    if (result) return reply.header('Cache-Control', 'no-store').send({
      outcome: [result.winnerSlot === null ? 'Ничья' : result.winnerSlot === slot ? 'Победа' : 'Поражение',
        result.rewards?.[slot] && rewardText(result.rewards[slot])].filter(Boolean).join(' · '),
    });
    const active = await pool.query(`SELECT battle_id FROM duel_invites WHERE battle_id<>$1
      AND $2 IN (creator_id,opponent_id) AND started_at IS NOT NULL AND battle_result IS NULL LIMIT 1`, [id, sub]);
    if (active.rowCount) return reply.code(409).send({ current: active.rows[0].battle_id });
    return reply.header('Cache-Control', 'no-store').send(await reserveCreatorRoom(id, valid.rows[0].slot));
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
