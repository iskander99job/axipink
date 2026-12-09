import Fastify from 'fastify';
import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import type { Pool } from 'pg';
import { registerDuelInvites } from './duel-invites';
import { registerArsenal } from './arsenal';
import { registerMaxDuelBot } from './max-duel-bot';
import { registerMaxAuth } from './max-auth';

const issuer = 'axpkgameissuer';

export async function createApi(pool: Pool) {
  const api = Fastify({ logger: false, bodyLimit: 16_384 });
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
      sign: { algorithm: 'HS256', iss: issuer, expiresIn: '3h' },
      verify: { algorithms: ['HS256'], allowedIss: issuer, requiredClaims: ['sub', 'exp'] },
    });
  }

  registerMaxAuth(api, pool, botToken);
  registerMaxDuelBot(api, pool, botToken);
  registerArsenal(api, pool);
  registerDuelInvites(api, pool);
  api.get('/api/player', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!api.jwt) return reply.code(503).send({ error: 'unavailable' });
    const claims = await request.jwtVerify<{ sub: string }>();
    const { rows } = await pool.query(
      `SELECT p.id, p.nickname, p.avatar_url AS "avatarUrl", p.xp, p.coins, p.banned,
         (SELECT r.id FROM ranks r WHERE r.min_xp <= p.xp ORDER BY r.min_xp DESC LIMIT 1) AS rank
       FROM players p WHERE p.id = $1`,
      [claims.sub],
    );
    const player = rows[0];
    if (!player) return reply.code(401).send({ error: 'unknown_player' });
    const { banned, ...profile } = player;
    if (banned) return reply.code(403).send({ error: 'banned' });
    return profile;
  });
  await api.ready();
  return api;
}
