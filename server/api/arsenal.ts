import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import type { ArsenalState, WeaponLevel } from '../../src/network/arsenal-api';

async function readArsenal(db: Pool | PoolClient, playerId: string) {
  const { rows } = await db.query<ArsenalState & { banned: boolean }>(
    `SELECT p.coins, p.banned,
       (SELECT COALESCE(jsonb_agg(w ORDER BY w.weapon_key, w.level), '[]'::jsonb) FROM weapons w) AS weapons,
       (SELECT COALESCE(jsonb_agg(jsonb_build_object('weapon_key', pw.weapon_key, 'level', pw.level)
         ORDER BY pw.weapon_key), '[]'::jsonb)
        FROM player_weapons pw WHERE pw.player_id = p.id) AS player_weapons
     FROM players p WHERE p.id = $1`,
    [playerId],
  );
  return rows[0];
}

export function registerArsenal(api: FastifyInstance, pool: Pool) {
  api.get('/api/player/arsenal', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!api.jwt) return reply.code(503).send({ error: 'unavailable' });
    const { sub } = await request.jwtVerify<{ sub: string }>();
    const row = await readArsenal(pool, sub);
    if (!row) return reply.code(401).send({ error: 'unknown_player' });
    const { banned, ...arsenal } = row;
    if (banned) return reply.code(403).send({ error: 'banned' });
    return arsenal;
  });

  api.post<{ Body: Partial<WeaponLevel> | undefined }>('/api/player/arsenal/purchase', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!api.jwt) return reply.code(503).send({ error: 'unavailable' });
    const { sub } = await request.jwtVerify<{ sub: string }>();
    const { weapon_key: weaponKey, level } = request.body ?? {};
    if (typeof weaponKey !== 'string' || !weaponKey ||
        typeof level !== 'number' || !Number.isInteger(level) || level < 1 || level > 2_147_483_647) {
      return reply.code(400).send({ error: 'invalid_request' });
    }
    const client = await pool.connect();
    let committed = false;
    try {
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      // Serialize all purchases for this player before reading inventory or balance.
      const { rows: [player] } = await client.query<{ coins: number; banned: boolean }>(
        'SELECT coins, banned FROM players WHERE id = $1 FOR UPDATE', [sub],
      );
      if (!player) return reply.code(401).send({ error: 'unknown_player' });
      if (player.banned) return reply.code(403).send({ error: 'banned' });

      const { rows: [offer] } = await client.query<{ price_coins: number; owned_level: number }>(
        `SELECT w.price_coins, COALESCE(pw.level, 0) AS owned_level
         FROM weapons w LEFT JOIN player_weapons pw ON pw.player_id = $1 AND pw.weapon_key = w.weapon_key
         WHERE w.weapon_key = $2 AND w.level = $3
         FOR SHARE OF w`,
        [sub, weaponKey, level],
      );
      if (!offer) return reply.code(404).send({ error: 'unknown_weapon_level' });
      if (level !== offer.owned_level + 1) return reply.code(409).send({ error: 'invalid_level' });
      if (player.coins < offer.price_coins) return reply.code(409).send({ error: 'insufficient_coins' });

      await client.query('UPDATE players SET coins = coins - $2 WHERE id = $1', [sub, offer.price_coins]);
      await client.query(
        `INSERT INTO player_weapons (player_id, weapon_key, level) VALUES ($1, $2, $3)
         ON CONFLICT (player_id, weapon_key) DO UPDATE SET level = EXCLUDED.level`,
        [sub, weaponKey, level],
      );
      const { banned, ...arsenal } = await readArsenal(client, sub);
      await client.query('COMMIT');
      committed = true;
      return arsenal;
    } finally {
      let reusable = committed;
      try {
        if (!committed) {
          await client.query('ROLLBACK');
          reusable = true;
        }
      } finally {
        client.release(!reusable);
      }
    }
  });
}
