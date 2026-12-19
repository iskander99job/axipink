import { hasWeaponLevel } from '../../src/weapon-catalog';
import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import type { ArsenalPurchase, ArsenalState } from '../../src/network/arsenal-api';

async function readArsenal(db: Pool | PoolClient, playerId: string) {
  const { rows } = await db.query<ArsenalState & { banned: boolean }>(
    `SELECT p.coins, p.xp, p.banned,
       (SELECT COALESCE(jsonb_agg(to_jsonb(w) || jsonb_build_object('min_xp', r.min_xp)
         ORDER BY w.weapon_key, w.level), '[]'::jsonb)
        FROM weapon_levels w JOIN ranks r ON r.id = w.min_rank_id) AS weapons,
       (SELECT COALESCE(jsonb_agg(w ORDER BY w.weapon_key), '[]'::jsonb)
        FROM weapons w WHERE w.base_uses IS NOT NULL) AS weapon_stock,
       (SELECT COALESCE(jsonb_agg(jsonb_build_object('weapon_key', pw.weapon_key, 'level', pw.level, 'extra_uses', pw.extra_uses)
         ORDER BY pw.weapon_key), '[]'::jsonb)
        FROM player_weapons pw WHERE pw.player_id = p.id) AS player_weapons
     FROM players p WHERE p.id = $1`,
    [playerId],
  );
  const arsenal = rows[0];
  if (arsenal) arsenal.weapons = arsenal.weapons.filter(({ weapon_key, level }) => hasWeaponLevel(weapon_key, level));
  return arsenal;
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

  api.post<{ Body: Partial<ArsenalPurchase> | undefined }>('/api/player/arsenal/purchase', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!api.jwt) return reply.code(503).send({ error: 'unavailable' });
    const { sub } = await request.jwtVerify<{ sub: string }>();
    const { weapon_key: weaponKey, level, extra_uses: extraUses } = request.body ?? {};
    if (typeof weaponKey !== 'string' || !weaponKey ||
        typeof level !== 'number' || !Number.isInteger(level) || level < 1 || level > 2_147_483_647 ||
        (extraUses !== undefined && (!Number.isInteger(extraUses) || extraUses < 1 || extraUses > 2_147_483_647))) {
      return reply.code(400).send({ error: 'invalid_request' });
    }
    if (!hasWeaponLevel(weaponKey, level)) return reply.code(409).send({ error: 'unsupported_weapon_level' });
    const client = await pool.connect();
    let committed = false;
    try {
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      // Serialize all purchases for this player before reading inventory or balance.
      const { rows: [player] } = await client.query<{ coins: number; xp: number; banned: boolean }>(
        'SELECT coins, xp, banned FROM players WHERE id = $1 FOR UPDATE', [sub],
      );
      if (!player) return reply.code(401).send({ error: 'unknown_player' });
      if (player.banned) return reply.code(403).send({ error: 'banned' });

      if (extraUses !== undefined) {
        const { rows: [stock] } = await client.query<{ price: number }>(
          `SELECT w.extra_use_price_coins AS price
           FROM weapons w JOIN player_weapons pw USING (weapon_key)
           WHERE pw.player_id = $1 AND w.weapon_key = $2 AND pw.level = $3
             AND pw.extra_uses = $4 - 1 AND $4 <= w.max_uses - w.base_uses
           FOR SHARE OF w`,
          [sub, weaponKey, level, extraUses],
        );
        if (!stock) return reply.code(409).send({ error: 'invalid_stock' });
        if (player.coins < stock.price) return reply.code(409).send({ error: 'insufficient_coins' });

        await client.query('UPDATE players SET coins = coins - $2 WHERE id = $1', [sub, stock.price]);
        await client.query(
          'UPDATE player_weapons SET extra_uses = $3 WHERE player_id = $1 AND weapon_key = $2',
          [sub, weaponKey, extraUses],
        );
      } else {
        const { rows: [offer] } = await client.query<{ price_coins: number; owned_level: number; min_xp: number }>(
          `SELECT w.price_coins, r.min_xp, COALESCE(pw.level, 0) AS owned_level
           FROM weapon_levels w JOIN ranks r ON r.id = w.min_rank_id
           LEFT JOIN player_weapons pw ON pw.player_id = $1 AND pw.weapon_key = w.weapon_key
           WHERE w.weapon_key = $2 AND w.level = $3
           FOR SHARE OF w`,
          [sub, weaponKey, level],
        );
        if (!offer) return reply.code(404).send({ error: 'unknown_weapon_level' });
        if (level !== offer.owned_level + 1) return reply.code(409).send({ error: 'invalid_level' });
        if (player.xp < offer.min_xp) return reply.code(409).send({ error: 'rank_required' });
        if (player.coins < offer.price_coins) return reply.code(409).send({ error: 'insufficient_coins' });

        await client.query('UPDATE players SET coins = coins - $2 WHERE id = $1', [sub, offer.price_coins]);
        await client.query(
          `INSERT INTO player_weapons (player_id, weapon_key, level) VALUES ($1, $2, $3)
           ON CONFLICT (player_id, weapon_key) DO UPDATE SET level = EXCLUDED.level`,
          [sub, weaponKey, level],
        );
      }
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
