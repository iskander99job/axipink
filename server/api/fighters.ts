import { and, eq, ne, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import type { FighterAction, FightersState } from '../../src/network/fighters-api';
import { playerTransaction, type Database } from '../db/drizzle-client';
import { assertPlayerSelection } from '../db/player-selection';
import { playerFighters, playerFighterSkins, players } from '../db/schema';

type FightersRow = Pick<FightersState, keyof FightersState> & { banned: boolean };

class FighterActionError extends Error {
  constructor(readonly status: 401 | 403 | 404 | 409, readonly code: string) {
    super(code);
  }
}

async function readFighters(db: Pick<Database, 'execute'>, id: string) {
  const { rows } = await db.execute<FightersRow>(sql`
    SELECT p.coins, p.xp, p.banned,
       jsonb_build_object('fighterKey', active.fighter_key, 'skin', active_skin.number) AS selected,
       (SELECT jsonb_agg(to_jsonb(f) || jsonb_build_object(
         'min_xp', r.min_xp, 'selected_skin', chosen.number, 'skins',
         (SELECT jsonb_agg(to_jsonb(s) || jsonb_build_object('min_xp', sr.min_xp,
            'owned', ps.player_id IS NOT NULL) ORDER BY s.number)
          FROM fighter_skins s JOIN ranks sr ON sr.id = s.min_rank_id
          LEFT JOIN player_fighter_skins ps ON ps.player_id = p.id AND ps.fighter_key = s.fighter_key AND ps.number = s.number
          WHERE s.fighter_key = f.fighter_key)
       ) ORDER BY f.fighter_key)
       FROM fighters f JOIN ranks r ON r.id = f.min_rank_id
       LEFT JOIN player_fighter_skins chosen
         ON chosen.player_id = p.id AND chosen.fighter_key = f.fighter_key AND chosen.is_selected) AS fighters
     FROM players p JOIN player_fighters active ON active.player_id = p.id AND active.is_selected
     JOIN player_fighter_skins active_skin
       ON active_skin.player_id = active.player_id AND active_skin.fighter_key = active.fighter_key AND active_skin.is_selected
     WHERE p.id = ${id}`
  );
  return rows[0];
}

export function registerFighters(api: FastifyInstance, pool: Pool, db: Database) {
  api.get('/api/player/fighters', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!api.jwt) return reply.code(503).send({ error: 'unavailable' });
    const { sub } = await request.jwtVerify<{ sub: string }>();
    const row = await readFighters(db, sub);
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

    try {
      return await playerTransaction(pool, async (tx) => {
        const [player] = await tx.select({ coins: players.coins, xp: players.xp, banned: players.banned })
          .from(players).where(eq(players.id, sub)).for('update');
        if (!player) throw new FighterActionError(401, 'unknown_player');
        if (player.banned) throw new FighterActionError(403, 'banned');

        const { rows: [offer] } = await tx.execute<{
          price: number; min_xp: number; owns_fighter: boolean; owns_skin: boolean;
        }>(sql`
          SELECT CASE WHEN s.number = 1 THEN f.price_coins ELSE s.price_coins END AS price,
            r.min_xp, pf.player_id IS NOT NULL AS owns_fighter, ps.player_id IS NOT NULL AS owns_skin
          FROM fighter_skins s JOIN fighters f USING (fighter_key)
          JOIN ranks r ON r.id = CASE WHEN s.number = 1 THEN f.min_rank_id ELSE s.min_rank_id END
          LEFT JOIN player_fighters pf ON pf.player_id = ${sub} AND pf.fighter_key = s.fighter_key
          LEFT JOIN player_fighter_skins ps ON ps.player_id = ${sub} AND ps.fighter_key = s.fighter_key AND ps.number = s.number
          WHERE s.fighter_key = ${fighterKey} AND s.number = ${skin}`
        );
        if (!offer) throw new FighterActionError(404, 'unknown_skin');

        if (action === 'select') {
          if (!offer.owns_fighter || !offer.owns_skin) throw new FighterActionError(409, 'skin_required');
          const playerRace = eq(playerFighters.playerId, sub);
          const raceSkins = and(eq(playerFighterSkins.playerId, sub), eq(playerFighterSkins.fighterKey, fighterKey));

          await tx.update(playerFighters).set({ isSelected: false })
            .where(and(playerRace, eq(playerFighters.isSelected, true), ne(playerFighters.fighterKey, fighterKey)));
          await tx.update(playerFighterSkins).set({ isSelected: false })
            .where(and(raceSkins, eq(playerFighterSkins.isSelected, true), ne(playerFighterSkins.number, skin)));
          const [race] = await tx.update(playerFighters).set({ isSelected: true })
            .where(and(playerRace, eq(playerFighters.fighterKey, fighterKey)))
            .returning({ fighterKey: playerFighters.fighterKey });
          const [selectedSkin] = await tx.update(playerFighterSkins).set({ isSelected: true })
            .where(and(raceSkins, eq(playerFighterSkins.number, skin)))
            .returning({ number: playerFighterSkins.number });
          if (!race || !selectedSkin) throw new Error('Не удалось сохранить выбор персонажа.');
        } else if (!offer.owns_skin) {
          if (skin > 1 && !offer.owns_fighter) throw new FighterActionError(409, 'fighter_required');
          if (player.xp < offer.min_xp) throw new FighterActionError(409, 'rank_required');
          if (player.coins < offer.price) throw new FighterActionError(409, 'insufficient_coins');

          const [charged] = await tx.update(players).set({ coins: sql`${players.coins} - ${offer.price}` })
            .where(eq(players.id, sub)).returning({ id: players.id });
          if (!charged) throw new Error('Не удалось списать монеты.');
          if (skin === 1) {
            await tx.insert(playerFighters).values({ playerId: sub, fighterKey });
          }
          await tx.insert(playerFighterSkins).values({
            playerId: sub, fighterKey, number: skin, isSelected: skin === 1,
          });
        }

        await assertPlayerSelection(tx, sub);
        const row = await readFighters(tx, sub);
        const owned = row?.fighters.find((fighter) => fighter.fighter_key === fighterKey)
          ?.skins.find(({ number }) => number === skin)?.owned;
        if (!row || !owned || (action === 'select' && (row.selected.fighterKey !== fighterKey || row.selected.skin !== skin))) {
          throw new Error('Не удалось прочитать итоговое состояние персонажа.');
        }
        const { banned, ...state } = row;
        return state;
      });
    } catch (error) {
      if (error instanceof FighterActionError) return reply.code(error.status).send({ error: error.code });
      throw error;
    }
  });
}
