import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { and, eq } from 'drizzle-orm';
import { readMaxProfile } from '../../src/platform/user-profile';
import { playerTransaction } from '../db/drizzle-client';
import { assertPlayerSelection } from '../db/player-selection';
import { playerFighters, playerFighterSkins, players, playerWeapons } from '../db/schema';
import { playerConfig } from '../player-config';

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
    const provider = 'max';
    const providerUserId = String(profile.id);
    const details = { nickname, avatarUrl: profile.photoUrl ?? null };
    const id = await playerTransaction(pool, async (tx) => {
      const [created] = await tx.insert(players).values({
        provider, providerUserId, ...details, xp: playerConfig.xp, coins: playerConfig.coins,
      })
        .onConflictDoNothing({ target: [players.provider, players.providerUserId] })
        .returning({ id: players.id });
      if (created) {
        const { id: playerId } = created;
        const { fighterKey, skin, weapons } = playerConfig;
        const startingWeapons = weapons.map(weapon => ({ playerId, ...weapon }));
        if (startingWeapons.length) await tx.insert(playerWeapons).values(startingWeapons);
        await tx.insert(playerFighters).values({ playerId, fighterKey, isSelected: true });
        const startingSkinNumbers = skin === 1 ? [1] : [1, skin];
        await tx.insert(playerFighterSkins).values(startingSkinNumbers.map(number => ({
          playerId, fighterKey, number, isSelected: number === skin,
        })));
        await assertPlayerSelection(tx, playerId);
        return playerId;
      }

      // A new statement sees the committed profile if another login inserted it concurrently.
      const [existing] = await tx.update(players).set(details)
        .where(and(eq(players.provider, provider), eq(players.providerUserId, providerUserId), eq(players.banned, false)))
        .returning({ id: players.id });
      if (!existing) return;
      await assertPlayerSelection(tx, existing.id);
      return existing.id;
    });
    if (!id) return reply.code(403).send({ error: 'banned' });
    return { accessToken: await reply.jwtSign({ sub: id }) };
  });
}
