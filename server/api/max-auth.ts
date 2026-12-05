import { createHmac, timingSafeEqual } from 'node:crypto';
import { createEndpoint, createRouter } from '@colyseus/core';
import type { Pool } from 'pg';
import { readMaxProfile } from '../../src/platform/user-profile';

const maxAgeSeconds = 3600;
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

export function maxAuthRouter(pool: Pool, botToken: string | undefined) {
  return createRouter({
    maxAuth: createEndpoint('/api/auth/max', { method: 'POST' }, async ({ body }) => {
      const headers = { 'Cache-Control': 'no-store' };
      if (!botToken) return Response.json({ error: 'unavailable' }, { status: 503, headers });
      if (typeof body !== 'string' || body.length > maxInitDataLength) {
        return Response.json({ error: 'invalid_request' }, { status: 400, headers });
      }
      const profile = verifiedProfile(body, botToken);
      if (!profile) return Response.json({ error: 'invalid_init_data' }, { status: 401, headers });

      const nickname = [profile.firstName, profile.lastName].filter(Boolean).join(' ') ||
        profile.username || 'Пользователь MAX';
      const { rows } = await pool.query(
        `INSERT INTO players AS player (provider, provider_user_id, nickname, avatar_url)
         VALUES ('max', $1, $2, $3)
         ON CONFLICT (provider, provider_user_id)
         DO UPDATE SET avatar_url = EXCLUDED.avatar_url WHERE NOT player.banned
         RETURNING id, nickname, avatar_url AS "avatarUrl", level, xp, coins`,
        [String(profile.id), nickname, profile.photoUrl ?? null],
      );
      if (!rows.length) return Response.json({ error: 'banned' }, { status: 403, headers });
      return Response.json(rows[0], { headers });
    }),
  });
}
