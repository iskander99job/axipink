import { randomInt } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { duelTransaction } from './db/duel-storage';
import { mapIds } from '../shared/game/maps/map-ids';
import { duelConfig, duelIdPattern, duelInviteCodePattern, interruptedDuel, interruptedDuelMessage, rewardText, type DuelResult } from '../shared/game/network/duel-config';
import type { DuelProfile } from '../shared/backend/game-control-types';
import { GameUnavailableError, type GameClient } from './game-client';

type Invite = { battle_id: string; creator_id: string; opponent_id: string | null; valid: boolean; finished: boolean };
type Participant = DuelProfile & { slot: number; result: DuelResult | null; started: boolean };
type InviteAccess = { id: string } | { status: 403 | 410 }
  | { status: 409; current: string } | { status: 409; error: 'seat_taken' };

async function currentBattle(db: Pool | PoolClient, id: string, player: string): Promise<string | undefined> {
  const { rows: [active] } = await db.query<{ battle_id: string }>(
    `SELECT battle_id FROM active_battles WHERE battle_id<>$1 AND $2 IN (player_1_id,player_2_id) LIMIT 1`, [id, player]);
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

function gameUnavailable(reply: FastifyReply) {
  return reply.code(503).send({ error: 'game_unavailable' });
}

export function registerDuelInvites(api: FastifyInstance, pool: Pool, game: GameClient) {
  let timer: NodeJS.Timeout;
  let running: Promise<void> | undefined;
  function cleanExpired() {
    running ??= duelTransaction(pool, async db => {
      const { rows } = await db.query<{ battle_id: string }>(`
        SELECT i.battle_id FROM duel_invites i WHERE i.expires_at<=clock_timestamp()
          AND NOT EXISTS (SELECT 1 FROM active_battles a WHERE a.battle_id=i.battle_id)
          AND NOT EXISTS (SELECT 1 FROM battle_history h WHERE h.battle_id=i.battle_id)
        ORDER BY i.battle_id FOR UPDATE OF i SKIP LOCKED`);
      if (!rows.length) return;
      // Use a fresh snapshot after locking the same invitations that start locks.
      await db.query(`DELETE FROM duel_invites i
        WHERE i.battle_id=ANY($1::uuid[]) AND i.expires_at<=clock_timestamp()
          AND NOT EXISTS (SELECT 1 FROM active_battles a WHERE a.battle_id=i.battle_id)
          AND NOT EXISTS (SELECT 1 FROM battle_history h WHERE h.battle_id=i.battle_id)`, [rows.map(row => row.battle_id)]);
    })
      .catch(error => console.error('Ошибка очистки просроченных приглашений', error))
      .finally(() => { running = undefined; });
    return running;
  }
  api.addHook('onReady', async () => {
    await cleanExpired();
    timer = setInterval(cleanExpired, 15 * 60_000);
    timer.unref();
  });
  api.addHook('onClose', async () => {
    clearInterval(timer);
    await running;
  });

  async function participant(id: string, player: string) {
    const { rows: [row] } = await pool.query<Participant>(
      `SELECT h.battle_result AS result, (a.battle_id IS NOT NULL OR h.battle_id IS NOT NULL) AS started,
         CASE WHEN p.id=i.creator_id THEN 0 ELSE 1 END AS slot,
         p.nickname AS name, p.xp, p.avatar_url AS "avatarUrl",
         jsonb_build_object('fighterKey', pf.fighter_key, 'skin', ps.number) AS appearance
       FROM duel_invites i JOIN players p ON p.id IN (i.creator_id,i.opponent_id)
       LEFT JOIN active_battles a ON a.battle_id=i.battle_id
       LEFT JOIN battle_history h ON h.battle_id=i.battle_id
       JOIN player_fighters pf ON pf.player_id = p.id AND pf.is_selected
       JOIN player_fighter_skins ps ON ps.player_id = pf.player_id AND ps.fighter_key = pf.fighter_key AND ps.is_selected
       WHERE i.battle_id=$1 AND p.id=$2 AND p.provider='max' AND NOT p.banned
         AND (a.battle_id IS NOT NULL OR h.battle_id IS NOT NULL OR i.expires_at>clock_timestamp())`, [id, player]);
    return row;
  }

  async function issueSeat(id: string, player: string, reply: FastifyReply, byCode = false) {
    const valid = await participant(id, player);
    if (!valid) return reply.code(410).send();
    const { slot, result, started, name, xp, avatarUrl, appearance } = valid;
    if (result) return finishedDuel(id, result, slot);
    const current = await currentBattle(pool, id, player);
    if (current) return reply.code(409).send({ current });
    const reservation = await game.reserve({
      id, slot, profile: { name, xp, avatarUrl: avatarUrl ?? undefined, appearance }, started,
    }).catch(error => {
      if (!(error instanceof GameUnavailableError)) throw error;
      return undefined;
    });
    if (reservation && 'seat' in reservation) {
      return byCode ? { battle_id: id, seat: reservation.seat } : reservation.seat;
    }
    // A room may finish or expire while the request is in flight.
    const latest = await participant(id, player);
    if (!latest) return reply.code(410).send();
    if (latest.result) return finishedDuel(id, latest.result, slot);
    if (reservation?.error === 'return_expired') {
      return reply.code(byCode ? 409 : 410).send({ error: 'return_expired' });
    }
    if (reservation?.error === 'duel_already_open') {
      return reply.code(409).send({ error: 'duel_already_open' });
    }
    return gameUnavailable(reply);
  }

  api.get<{ Querystring: { last?: string } }>('/api/duel-invites/resume', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!api.jwt) return reply.code(503).send();
    const { sub } = await request.jwtVerify<{ sub: string }>();
    const { last } = request.query;
    const lastId = typeof last === 'string' && duelIdPattern.test(last) ? last : null;
    const { rows } = await pool.query<{ battle_id: string; slot: number; active: boolean }>(
      `SELECT battle_id, slot, active FROM (
         SELECT battle_id, CASE WHEN player_1_id=$1 THEN 0 ELSE 1 END AS slot, true AS active, started_at
         FROM active_battles WHERE $1 IN (player_1_id,player_2_id)
         UNION ALL
         SELECT battle_id, CASE WHEN player_1_id=$1 THEN 0 ELSE 1 END AS slot, false AS active, started_at
         FROM battle_history WHERE battle_id=$2 AND $1 IN (player_1_id,player_2_id)
       ) candidates
       WHERE EXISTS (SELECT 1 FROM players WHERE id=$1 AND provider='max' AND NOT banned)
       ORDER BY started_at DESC`, [sub, lastId]);
    const active = rows.find(row => row.active);
    const previous = rows.find(row => !row.active)?.battle_id ?? null;
    if (!active) return { battle_id: previous };
    const id = active.battle_id;
    const allowed = await game.canReturn({ id, slot: active.slot }).catch(error => {
      if (!(error instanceof GameUnavailableError)) throw error;
      return undefined;
    });
    if (allowed) return { battle_id: id };
    if ((await participant(id, sub))?.result) return { battle_id: id };
    if (allowed === false) return { battle_id: previous };
    return gameUnavailable(reply);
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

    const available = await game.surrender({ id, slot: duel.slot }).then(() => true, error => {
      if (!(error instanceof GameUnavailableError)) throw error;
      return false;
    });
    const saved = await participant(id, sub);
    if (saved?.result) return finishedDuel(id, saved.result, saved.slot);
    if (!available) return gameUnavailable(reply);
    return reply.code(409).send({ error: 'duel_not_finished' });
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

    const opened = await duelTransaction<InviteAccess>(pool, async db => {
      const { rows: [locked] } = await db.query<{ battle_id: string }>(
        'SELECT battle_id FROM duel_invites WHERE code=$1 FOR UPDATE', [code]);
      if (!locked) return { status: 410 };
      const { rows: [invite] } = await db.query<Invite>(
        `SELECT i.battle_id, i.creator_id, i.opponent_id,
           (a.battle_id IS NOT NULL OR h.battle_id IS NOT NULL OR i.expires_at>clock_timestamp()) AS valid,
           h.battle_id IS NOT NULL AS finished
         FROM duel_invites i LEFT JOIN active_battles a ON a.battle_id=i.battle_id
         LEFT JOIN battle_history h ON h.battle_id=i.battle_id
         WHERE i.battle_id=$1`, [locked.battle_id]);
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
        `UPDATE duel_invites i SET opponent_id=$2
         WHERE i.battle_id=$1 AND i.opponent_id IS NULL AND i.expires_at>clock_timestamp()
           AND NOT EXISTS (SELECT 1 FROM active_battles a WHERE a.battle_id=i.battle_id)
           AND NOT EXISTS (SELECT 1 FROM battle_history h WHERE h.battle_id=i.battle_id)`, [invite.battle_id, sub]);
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
    const created = await duelTransaction(pool, async db => {
      const { rowCount } = await db.query(
        "SELECT id FROM players WHERE id=$1 AND provider='max' AND NOT banned FOR UPDATE", [sub]);
      if (!rowCount) return { status: 403 } as const;
      const { rows: [existing] } = await db.query<{ battle_id: string; expires_in_ms: number; started: boolean }>(
        `SELECT i.battle_id, EXTRACT(epoch FROM i.expires_at-clock_timestamp())::float8 * 1000 AS expires_in_ms,
           EXISTS (SELECT 1 FROM active_battles a WHERE a.battle_id=i.battle_id)
           OR EXISTS (SELECT 1 FROM battle_history h WHERE h.battle_id=i.battle_id) AS started
         FROM duel_invites i WHERE i.creator_id=$1 AND i.code=$2`, [sub, code]);
      if (existing) {
        const { started, ...invite } = existing;
        return started || invite.expires_in_ms > 0 ? { status: 200, invite } as const : { status: 410 } as const;
      }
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
