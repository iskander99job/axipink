import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import type { FighterAction, FightersState } from '../../src/network/fighters-api';

async function readFighters(db: Pool | PoolClient, id: string) {
  const { rows } = await db.query<FightersState & { banned: boolean }>(
    `SELECT p.coins, p.xp, p.banned,
       jsonb_build_object('fighterKey', p.selected_fighter_key, 'skin', active.selected_skin) AS selected,
       (SELECT jsonb_agg(to_jsonb(f) || jsonb_build_object(
         'min_xp', r.min_xp, 'selected_skin', owned.selected_skin, 'skins',
         (SELECT jsonb_agg(to_jsonb(s) || jsonb_build_object('min_xp', sr.min_xp,
            'owned', CASE WHEN s.number = 1 THEN owned.player_id IS NOT NULL ELSE ps.player_id IS NOT NULL END) ORDER BY s.number)
          FROM fighter_skins s JOIN ranks sr ON sr.id = s.min_rank_id
          LEFT JOIN player_fighter_skins ps ON ps.player_id = p.id AND ps.fighter_key = s.fighter_key AND ps.number = s.number
          WHERE s.fighter_key = f.fighter_key)
       ) ORDER BY f.fighter_key)
       FROM fighters f JOIN ranks r ON r.id = f.min_rank_id
       LEFT JOIN player_fighters owned ON owned.player_id = p.id AND owned.fighter_key = f.fighter_key) AS fighters
     FROM players p JOIN player_fighters active
       ON active.player_id = p.id AND active.fighter_key = p.selected_fighter_key
     WHERE p.id = $1`,
    [id],
  );
  return rows[0];
}

export function registerFighters(api: FastifyInstance, pool: Pool) {
  api.get('/api/player/fighters', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!api.jwt) return reply.code(503).send({ error: 'unavailable' });
    const { sub } = await request.jwtVerify<{ sub: string }>();
    const row = await readFighters(pool, sub);
    if (!row) return reply.code(401).send({ error: 'unknown_player' });
    const { banned, ...state } = row;
    if (banned) return reply.code(403).send({ error: 'banned' });
    return state;
  });

  api.post<{ Body: Partial<FighterAction> }>('/api/player/fighters', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!api.jwt) return reply.code(503).send({ error: 'unavailable' });
    const { sub } = await request.jwtVerify<{ sub: string }>();
    const { fighterKey, skin, action } = request.body ?? {};
    if (typeof fighterKey !== 'string' || typeof skin !== 'number' ||
        !Number.isInteger(skin) || skin < 1 || skin > 2_147_483_647 ||
        (action !== 'purchase' && action !== 'select')) {
      return reply.code(400).send({ error: 'invalid_request' });
    }
    const client = await pool.connect();
    let committed = false;
    try {
      await client.query('BEGIN');
      const { rows: [player] } = await client.query<{ coins: number; xp: number; banned: boolean }>(
        'SELECT coins, xp, banned FROM players WHERE id = $1 FOR UPDATE', [sub],
      );
      if (!player) return reply.code(401).send({ error: 'unknown_player' });
      if (player.banned) return reply.code(403).send({ error: 'banned' });

      const { rows: [offer] } = await client.query<{
        price: number; min_xp: number; owns_fighter: boolean; owns_skin: boolean;
      }>(
        `SELECT CASE WHEN s.number = 1 THEN f.price_coins ELSE s.price_coins END AS price,
           r.min_xp, pf.player_id IS NOT NULL AS owns_fighter,
           CASE WHEN s.number = 1 THEN pf.player_id IS NOT NULL ELSE ps.player_id IS NOT NULL END AS owns_skin
         FROM fighter_skins s JOIN fighters f USING (fighter_key)
         JOIN ranks r ON r.id = CASE WHEN s.number = 1 THEN f.min_rank_id ELSE s.min_rank_id END
         LEFT JOIN player_fighters pf ON pf.player_id = $1 AND pf.fighter_key = s.fighter_key
         LEFT JOIN player_fighter_skins ps ON ps.player_id = $1 AND ps.fighter_key = s.fighter_key AND ps.number = s.number
         WHERE s.fighter_key = $2 AND s.number = $3`,
        [sub, fighterKey, skin],
      );
      if (!offer) return reply.code(404).send({ error: 'unknown_skin' });

      if (action === 'select') {
        if (!offer.owns_skin) return reply.code(409).send({ error: 'skin_required' });
        await client.query(
          'UPDATE player_fighters SET selected_skin = $3 WHERE player_id = $1 AND fighter_key = $2',
          [sub, fighterKey, skin],
        );
        await client.query('UPDATE players SET selected_fighter_key = $2 WHERE id = $1', [sub, fighterKey]);
      } else if (!offer.owns_skin) {
        if (skin > 1 && !offer.owns_fighter) return reply.code(409).send({ error: 'fighter_required' });
        if (player.xp < offer.min_xp) return reply.code(409).send({ error: 'rank_required' });
        if (player.coins < offer.price) return reply.code(409).send({ error: 'insufficient_coins' });
        await client.query('UPDATE players SET coins = coins - $2 WHERE id = $1', [sub, offer.price]);
        if (skin === 1) {
          await client.query('INSERT INTO player_fighters (player_id, fighter_key) VALUES ($1, $2)', [sub, fighterKey]);
        } else {
          await client.query(
            'INSERT INTO player_fighter_skins (player_id, fighter_key, number) VALUES ($1, $2, $3)',
            [sub, fighterKey, skin],
          );
        }
      }
      const { banned, ...state } = await readFighters(client, sub);
      await client.query('COMMIT');
      committed = true;
      return state;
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
