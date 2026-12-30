import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import type { BotDifficulty } from '../shared/game/battle/bot-config';
import { missionRewards } from '../shared/game/battle/mission-rewards';

export function registerMissions(api: FastifyInstance, pool: Pool) {
  api.post<{ Body: { difficulty?: string } }>('/api/player/missions/reward', async (request, reply) => {
    if (!api.jwt) return reply.code(503).send({ error: 'unavailable' });
    const { sub } = await request.jwtVerify<{ sub: string }>();
    const difficulty = request.body?.difficulty;
    if (typeof difficulty !== 'string' || !Object.hasOwn(missionRewards, difficulty)) {
      return reply.code(400).send({ error: 'invalid_difficulty' });
    }

    const reward = missionRewards[difficulty as BotDifficulty];
    const { rowCount } = await pool.query(`
      UPDATE players SET xp = xp + $2, coins = coins + $3
      WHERE id = $1 AND NOT banned`, [sub, reward.xp, reward.coins]);
    if (!rowCount) return reply.code(403).send({ error: 'player_unavailable' });
    return reward;
  });
}
