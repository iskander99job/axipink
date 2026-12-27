import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { readMaxProfile } from '../../src/platform/user-profile';

const maxAgeSeconds = 3_600;
const maxInitDataLength = 16_384;

function verifiedProfile(initData: string, botToken: string) {
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash || !/^[a-f0-9]{64}$/i.test(hash)) return;
  if (new Set(params.keys()).size !== params.size) return;
  params.delete('hash');
  params.sort();

  const data = Array.from(params, ([key, value]) => `${key}=${value}`).join('\n');
  const key = createHmac('sha256', 'WebAppData').update(botToken).digest();
  const expected = createHmac('sha256', key).update(data).digest();
  if (!timingSafeEqual(expected, Buffer.from(hash, 'hex'))) return;

  const date = params.get('auth_date');
  if (!date || !/^\d+$/.test(date)) return;
  const age = Math.floor(Date.now() / 1000) - Number(date);
  if (age < -30 || age > maxAgeSeconds) return;

  const user = params.get('user');
  if (!user) return;
  try {
    const profile = readMaxProfile(JSON.parse(user));
    if (profile.id !== undefined && profile.id > 0) return { ...profile, id: profile.id };
  } catch {
    return;
  }
}

export function registerMaxAuth(api: FastifyInstance, pool: Pool, botToken: string | undefined) {
  api.post<{ Body: string }>('/api/auth/max', {
    bodyLimit: maxInitDataLength,
    schema: { body: { type: 'string', minLength: 1 } },
  }, async ({ body }, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!botToken || !api.jwt) return reply.code(503).send({ error: 'unavailable' });
    if (typeof body !== 'string') return reply.code(400).send({ error: 'invalid_request' });
    const profile = verifiedProfile(body, botToken);
    if (!profile) return reply.code(401).send({ error: 'invalid_init_data' });

    const nickname = profile.firstName?.split(/\s+/, 1)[0] || 'Пользователь MAX';
    const { rows } = await pool.query<{ id: string }>(
      `WITH player AS (
         INSERT INTO players AS existing (provider, provider_user_id, nickname, avatar_url)
         VALUES ('max', $1, $2, $3)
         ON CONFLICT (provider, provider_user_id)
         DO UPDATE SET nickname = EXCLUDED.nickname, avatar_url = EXCLUDED.avatar_url
         WHERE NOT existing.banned
         RETURNING id
       ), starter AS (
         INSERT INTO player_weapons (player_id, weapon_key, level)
         SELECT id, 'bazooka', 1 FROM player
         ON CONFLICT (player_id, weapon_key) DO NOTHING
       ), fighter AS (
         INSERT INTO player_fighters (player_id, fighter_key)
         SELECT id, 'bear' FROM player
         ON CONFLICT (player_id, fighter_key) DO NOTHING
       )
       SELECT id FROM player`,
      [String(profile.id), nickname, profile.photoUrl ?? null],
    );
    if (!rows.length) return reply.code(403).send({ error: 'banned' });
    return { accessToken: await reply.jwtSign({ sub: rows[0].id }) };
  });
}
