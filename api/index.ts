import Fastify, { type FastifyInstance } from 'fastify';
import { registerInternalRoutes } from '../shared/backend/internal-http';
import { registerDuelControl } from './duel-control';
import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import type { Pool } from 'pg';
import type { Database } from './db/drizzle-client';
import type { GameClient } from './game-client';
import { registerDuelInvites } from './duel-invites';
import { registerArsenal } from './arsenal';
import { registerFighters } from './fighters';
import { registerMaxAuth } from './max-auth';
import { registerMissions } from './missions';

const issuer = 'axpkgameissuer';

export async function createApi(pool: Pool, db: Database, game: GameClient, key: string) {
  const api = Fastify({ logger: false, bodyLimit: 16_384 });
  registerInternalRoutes(api, key, scope => registerDuelControl(scope, pool, game));
  api.register(async scope => registerPublicRoutes(scope, pool, db, game));
  await api.ready();
  return api;
}

async function registerPublicRoutes(api: FastifyInstance, pool: Pool, db: Database, game: GameClient) {
  const jwtSecret = process.env.JWT_SECRET;
  const botToken = process.env.MAX_BOT_TOKEN;
  if (jwtSecret && (Buffer.byteLength(jwtSecret) < 32 || jwtSecret === botToken)) {
    throw Error('JWT_SECRET должен быть отдельным секретом длиной не менее 32 байт.');
  }

  await api.register(cors, {
    origin: '*',
    methods: ['GET', 'POST'],
    allowedHeaders: ['Content-Type', 'Authorization', 'ngrok-skip-browser-warning'],
  });
  if (jwtSecret) {
    await api.register(jwt, {
      secret: jwtSecret,
      sign: { algorithm: 'HS256', iss: issuer, expiresIn: '30d' },
      verify: { algorithms: ['HS256'], allowedIss: issuer, requiredClaims: ['sub', 'exp'] },
    });
  }

  registerMaxAuth(api, pool, botToken);
  registerArsenal(api, pool);
  registerFighters(api, pool, db);
  registerDuelInvites(api, pool, game);
  registerMissions(api, pool);
  api.get('/api/player', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!api.jwt) return reply.code(503).send({ error: 'unavailable' });
    const claims = await request.jwtVerify<{ sub: string }>();
    const { rows } = await pool.query(
      `SELECT p.id, p.nickname, p.avatar_url AS "avatarUrl", p.xp, p.coins, p.banned,
         jsonb_build_object('fighterKey', pf.fighter_key, 'skin', ps.number) AS fighter,
         current_rank.id AS rank, current_rank.max_hp AS "maxHp", current_rank.min_xp AS "rankMinXp",
         (SELECT MIN(r.min_xp) FROM ranks r WHERE r.min_xp > p.xp) AS "nextRankXp"
       FROM players p JOIN player_fighters pf ON pf.player_id = p.id AND pf.is_selected
       JOIN player_fighter_skins ps ON ps.player_id = pf.player_id AND ps.fighter_key = pf.fighter_key AND ps.is_selected
       LEFT JOIN LATERAL (
         SELECT r.id, r.min_xp, r.max_hp FROM ranks r WHERE r.min_xp <= p.xp ORDER BY r.min_xp DESC LIMIT 1
       ) current_rank ON true
       WHERE p.id = $1`,
      [claims.sub],
    );
    const player = rows[0];
    if (!player) return reply.code(401).send({ error: 'unknown_player' });
    const { banned, ...profile } = player;
    if (banned) return reply.code(403).send({ error: 'banned' });
    return profile;
  });
}
