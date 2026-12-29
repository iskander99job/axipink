import { randomInt } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { mapIds } from '../../src/maps';
import { duelConfig, duelIdPattern, duelInviteCodePattern, interruptedDuel, interruptedDuelMessage, rewardText, type DuelResult } from '../../src/network/duel-config';
import {
  canReturn, interruptFailedSaves, reserveCreatorRoom, returnDeadline, surrenderCreatorDuel, type DuelProfile,
} from '../creator-duel';

type Invite = { battle_id: string; creator_id: string; opponent_id: string | null; valid: boolean; finished: boolean };
type Participant = DuelProfile & { slot: number; result: DuelResult | null; started: boolean };
type InviteAccess = { id: string } | { status: 403 | 410 }
  | { status: 409; current: string } | { status: 409; error: 'seat_taken' };

async function inviteTransaction<T>(pool: Pool, action: (db: PoolClient) => Promise<T>) {
  const db = await pool.connect();
  let discard = false;
  try {
    await db.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const result = await action(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    try { await db.query('ROLLBACK'); } catch { discard = true; }
    throw error;
  } finally {
    db.release(discard);
  }
}

async function currentBattle(db: Pool | PoolClient, id: string, player: string): Promise<string | undefined> {
  const { rows: [active] } = await db.query<{ battle_id: string }>(
    `SELECT battle_id FROM duel_invites WHERE battle_id<>$1 AND $2 IN (creator_id,opponent_id)
     AND started_at IS NOT NULL AND battle_result IS NULL LIMIT 1`, [id, player]);
  return active?.battle_id;
}

function finishedDuel(id: string, result: DuelResult, slot: number) {
  if (result.kind === interruptedDuel) {
    return { battle_id: id, kind: result.kind, outcome: interruptedDuelMessage };
  }
  const outcome = [result.winnerSlot === null ? 'Ничья' : result.winnerSlot === slot ? 'Победа' : 'Поражение',
    result.rewards?.[slot] && rewardText(result.rewards[slot])].filter(Boolean).join(' · ');
  return { battle_id: id, outcome };
}

export function registerDuelInvites(api: FastifyInstance, pool: Pool) {
  let timer: NodeJS.Timeout;
  let interruptionTimer: NodeJS.Timeout;
  let running: Promise<void> | undefined;
  function cleanExpired() {
    running ??= pool.query('DELETE FROM duel_invites WHERE started_at IS NULL AND expires_at <= now()')
      .then(() => {})
      .catch(error => console.error('Ошибка очистки просроченных приглашений', error))
      .finally(() => { running = undefined; });
    return running;
  }
  api.addHook('onReady', async () => {
    await cleanExpired();
    timer = setInterval(cleanExpired, 15 * 60_000);
    timer.unref();
    interruptionTimer = setInterval(() => void interruptFailedSaves(pool), 30_000).unref();
  });
  api.addHook('onClose', async () => {
    clearInterval(timer);
    clearInterval(interruptionTimer);
    await interruptFailedSaves(pool);
    await running;
  });

  async function participant(id: string, player: string) {
    const { rows: [row] } = await pool.query<Participant>(
      `SELECT i.battle_result AS result, i.started_at IS NOT NULL AS started,
         CASE WHEN p.id=i.creator_id THEN 0 ELSE 1 END AS slot,
         p.nickname AS name, p.xp, p.avatar_url AS "avatarUrl",
         jsonb_build_object('fighterKey', pf.fighter_key, 'skin', ps.number) AS appearance
       FROM duel_invites i JOIN players p ON p.id IN (i.creator_id,i.opponent_id)
       JOIN player_fighters pf ON pf.player_id = p.id AND pf.is_selected
       JOIN player_fighter_skins ps ON ps.player_id = pf.player_id AND ps.fighter_key = pf.fighter_key AND ps.is_selected
       WHERE i.battle_id=$1 AND p.id=$2 AND p.provider='max' AND NOT p.banned
         AND (i.started_at IS NOT NULL OR i.expires_at>clock_timestamp())`, [id, player]);
    return row;
  }

  async function issueSeat(id: string, player: string, reply: FastifyReply, byCode = false) {
    const valid = await participant(id, player);
    if (!valid) return reply.code(410).send();
    const { slot, result, name, xp, avatarUrl, appearance } = valid;
    if (result) return finishedDuel(id, result, slot);
    const current = await currentBattle(pool, id, player);
    if (current) return reply.code(409).send({ current });
    try {
      const seat = await reserveCreatorRoom(id, slot, { name, xp, avatarUrl: avatarUrl ?? undefined, appearance });
      if (!seat) return reply.code(409).send({ error: 'duel_already_open' });
      return byCode ? { battle_id: id, seat } : seat;
    } catch (error) {
      // The room may expire or finish between reading PostgreSQL and reserving the seat.
      const latest = await participant(id, player);
      if (!latest) return reply.code(410).send();
      if (latest.result) return finishedDuel(id, latest.result, slot);
      const deadline = returnDeadline(id, slot);
      if (deadline !== undefined && deadline <= Date.now()) {
        return reply.code(byCode ? 409 : 410).send({ error: 'return_expired' });
      }
      throw error;
    }
  }

  api.get<{ Querystring: { last?: string } }>('/api/duel-invites/resume', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!api.jwt) return reply.code(503).send();
    const { sub } = await request.jwtVerify<{ sub: string }>();
    const { rows } = await pool.query(
      `SELECT battle_id, battle_result AS result, CASE WHEN creator_id=$1 THEN 0 ELSE 1 END AS slot FROM duel_invites
       WHERE $1 IN (creator_id,opponent_id) AND started_at IS NOT NULL
       AND (battle_result IS NULL OR battle_id::text=$2)
       ORDER BY started_at DESC`, [sub, request.query.last ?? '']);
    return { battle_id: rows.find(row => canReturn(row.battle_id, row.slot))?.battle_id ?? rows.find(row => row.result)?.battle_id ?? null };
  });

  api.post<{ Params: { id: string } }>('/api/duel-invites/:id/surrender', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!api.jwt) return reply.code(503).send();
    const { sub } = await request.jwtVerify<{ sub: string }>();
    const id = request.params.id.toLowerCase();
    if (!duelIdPattern.test(id)) return reply.code(400).send();
    const duel = await participant(id, sub);
    if (!duel?.started) return reply.code(403).send();
    if (duel.result) return finishedDuel(id, duel.result, duel.slot);

    await surrenderCreatorDuel(id, duel.slot);
    await interruptFailedSaves(pool);
    const saved = await participant(id, sub);
    if (!saved?.result) return reply.code(409).send({ error: 'duel_not_finished' });
    return finishedDuel(id, saved.result, duel.slot);
  });

  api.post<{ Params: { id: string } }>('/api/duel-invites/:id/seat', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!api.jwt) return reply.code(503).send();
    const { sub } = await request.jwtVerify<{ sub: string }>();
    if (!duelIdPattern.test(request.params.id)) return reply.code(400).send();
    return issueSeat(request.params.id.toLowerCase(), sub, reply);
  });

  api.post<{ Body: { code?: string } }>('/api/duel-invites/open', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!api.jwt) return reply.code(503).send();
    const { sub } = await request.jwtVerify<{ sub: string }>();
    const code = request.body?.code;
    if (typeof code !== 'string' || !duelInviteCodePattern.test(code)) return reply.code(400).send();

    const opened = await inviteTransaction<InviteAccess>(pool, async db => {
      const { rows: [invite] } = await db.query<Invite>(
        `SELECT battle_id, creator_id, opponent_id, started_at IS NOT NULL OR expires_at>clock_timestamp() AS valid,
           battle_result IS NOT NULL AS finished
         FROM duel_invites WHERE code=$1 FOR UPDATE`, [code]);
      if (!invite?.valid) return { status: 410 };

      // Same lock order as inspectDuelStart: invite first, then the player.
      const { rowCount } = await db.query(
        "SELECT id FROM players WHERE id=$1 AND provider='max' AND NOT banned FOR UPDATE", [sub]);
      if (!rowCount) return { status: 403 };
      const isParticipant = sub === invite.creator_id || sub === invite.opponent_id;
      if (!isParticipant && (invite.opponent_id || invite.finished)) return { status: 409, error: 'seat_taken' };
      if (isParticipant) return { id: invite.battle_id };

      const current = await currentBattle(db, invite.battle_id, sub);
      if (current) return { status: 409, current };
      const claimed = await db.query(
        `UPDATE duel_invites SET opponent_id=$2
         WHERE battle_id=$1 AND opponent_id IS NULL AND started_at IS NULL
           AND battle_result IS NULL AND expires_at>clock_timestamp()`, [invite.battle_id, sub]);
      return claimed.rowCount ? { id: invite.battle_id } : { status: 410 };
    });

    if ('id' in opened) {
      // Colyseus may read the invite with another connection. Commit and release the lock first.
      return issueSeat(opened.id, sub, reply, true);
    }
    if (opened.status === 409) {
      return reply.code(409).send('current' in opened ? { current: opened.current } : { error: opened.error });
    }
    return reply.code(opened.status).send();
  });

  api.post<{ Body: { code?: string } }>('/api/duel-invites', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!api.jwt) return reply.code(503).send();
    const { sub } = await request.jwtVerify<{ sub: string }>();
    const code = request.body?.code;
    if (typeof code !== 'string' || !duelInviteCodePattern.test(code)) return reply.code(400).send();
    const created = await inviteTransaction(pool, async db => {
      const { rowCount } = await db.query(
        "SELECT id FROM players WHERE id=$1 AND provider='max' AND NOT banned FOR UPDATE", [sub]);
      if (!rowCount) return { status: 403 } as const;
      const { rows: [existing] } = await db.query<{ battle_id: string; expires_in_ms: number }>(
        `SELECT battle_id, EXTRACT(epoch FROM expires_at-clock_timestamp())::float8 * 1000 AS expires_in_ms
         FROM duel_invites WHERE creator_id=$1 AND code=$2`, [sub, code]);
      if (existing) return existing.expires_in_ms > 0 ? { status: 200, invite: existing } as const : { status: 410 } as const;
      const mapId = mapIds[randomInt(mapIds.length)];
      const { rows: [invite] } = await db.query(
        `INSERT INTO duel_invites (creator_id, code, expires_at, map_id)
         VALUES ($1, $2, now() + make_interval(hours => $3), $4)
         ON CONFLICT (code) DO NOTHING
         RETURNING battle_id, EXTRACT(epoch FROM expires_at-clock_timestamp())::float8 * 1000 AS expires_in_ms`,
        [sub, code, duelConfig.unstartedDuelTimeoutHours, mapId]);
      return invite ? { status: 201, invite } as const : { status: 409 } as const;
    });
    return reply.code(created.status).send(created.status === 409 ? { error: 'code_conflict' } : created.invite);
  });
}
