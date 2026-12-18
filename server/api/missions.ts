import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import type { BotDifficulty } from '../../src/battle/bot-config';
import { missionRewards, type MissionOutcome } from '../../src/battle/mission-rewards';

interface MissionResult {
  outcome: MissionOutcome;
  reward_xp: number;
  reward_coins: number;
}

export function registerMissions(api: FastifyInstance, pool: Pool) {
  api.post<{ Body: { difficulty?: string } }>('/api/player/missions/start', async (request, reply) => {
    if (!api.jwt) return reply.code(503).send({ error: 'unavailable' });
    const { sub } = await request.jwtVerify<{ sub: string }>();
    const difficulty = request.body?.difficulty;
    if (typeof difficulty !== 'string' || !Object.hasOwn(missionRewards, difficulty)) {
      return reply.code(400).send({ error: 'invalid_difficulty' });
    }
    const { xp, coins } = missionRewards[difficulty as BotDifficulty];
    const { rows: [mission] } = await pool.query<{ id: string }>(`
      INSERT INTO mission_results (player_id, difficulty, reward_xp, reward_coins)
      SELECT id, $2, $3, $4 FROM players WHERE id = $1 AND NOT banned
      RETURNING id`, [sub, difficulty, xp, coins]);
    if (!mission) return reply.code(403).send({ error: 'player_unavailable' });
    return mission;
  });

  api.post<{ Body: { id?: string; outcome?: MissionOutcome } }>('/api/player/missions/finish', async (request, reply) => {
    if (!api.jwt) return reply.code(503).send({ error: 'unavailable' });
    const { sub } = await request.jwtVerify<{ sub: string }>();
    const { id, outcome } = request.body ?? {};
    if (typeof id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id) ||
      (outcome !== 'win' && outcome !== 'loss' && outcome !== 'draw')) {
      return reply.code(400).send({ error: 'invalid_result' });
    }
    // Finalize and credit in the same statement. Only the request that finalizes can credit.
    const { rows: [saved] } = await pool.query<MissionResult>(`
      WITH finished AS (
        UPDATE mission_results m SET outcome = $3
        FROM players p WHERE p.id = m.player_id AND NOT p.banned
          AND m.id = $1 AND m.player_id = $2 AND m.outcome IS NULL
          AND m.started_at > now() - interval '3 hours'
        RETURNING m.player_id, m.outcome, m.reward_xp, m.reward_coins
      ), credited AS (
        UPDATE players p SET xp = p.xp + f.reward_xp, coins = p.coins + f.reward_coins
        FROM finished f WHERE p.id = f.player_id AND f.outcome = 'win'
      )
      SELECT outcome, reward_xp, reward_coins FROM finished`, [id, sub, outcome]);

    // A separate statement sees a concurrent completion, including after a lost response.
    const result = saved ?? (await pool.query<MissionResult>(`
      SELECT m.outcome, m.reward_xp, m.reward_coins
      FROM mission_results m JOIN players p ON p.id = m.player_id AND NOT p.banned
      WHERE m.id = $1 AND m.player_id = $2 AND m.outcome IS NOT NULL`, [id, sub])).rows[0];
    if (!result) return reply.code(404).send({ error: 'mission_unavailable' });
    if (result.outcome !== outcome) return reply.code(409).send({ error: 'result_already_saved' });
    return { xp: outcome === 'win' ? result.reward_xp : 0, coins: outcome === 'win' ? result.reward_coins : 0 };
  });
}
