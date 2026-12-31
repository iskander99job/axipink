import { ownedWeapons, teleportUses, type BattleInventoryItem } from '../shared/game/weapons/weapon-inventory';
import type { Pool, PoolClient } from 'pg';
import type { DuelArsenal } from '../shared/game/network/duel-arsenal';
import { duelTransaction, lockDuelPlayers } from './db/duel-storage';
import type { ArsenalResult, BattleAttempt, RoomData, StartRequest, StartResult } from '../shared/backend/game-control-types';

export async function loadCreatorDuel(pool: Pool, id: string): Promise<RoomData | null> {
  const { rows: [row] } = await pool.query(
    `SELECT i.expires_at, i.map_id, p.nickname, p.xp, p.avatar_url, r.nickname AS rival,
      r.xp AS rival_xp, r.avatar_url AS rival_avatar
     FROM duel_invites i JOIN players p ON p.id=i.creator_id
     LEFT JOIN players r ON r.id=i.opponent_id
     WHERE i.battle_id=$1 AND i.expires_at>clock_timestamp()
       AND NOT EXISTS (SELECT 1 FROM active_battles a WHERE a.battle_id=i.battle_id)
       AND NOT EXISTS (SELECT 1 FROM battle_history h WHERE h.battle_id=i.battle_id)`, [id]);
  if (!row) return null;
  return {
    expiresAt: Number(row.expires_at),
    mapId: row.map_id,
    profiles: [
      { name: row.nickname, xp: row.xp, avatarUrl: row.avatar_url ?? undefined },
      { name: row.rival ?? 'Соперник', xp: row.rival_xp ?? 100, avatarUrl: row.rival_avatar ?? undefined },
    ],
  };
}

type DuelParticipants = { creator_id: string; opponent_id: string | null };

async function readArsenal(db: Pool | PoolClient, { creator_id, opponent_id }: DuelParticipants): Promise<DuelArsenal> {
  const { rows } = await db.query<BattleInventoryItem & { player_id: string }>(
    `SELECT pw.player_id, pw.weapon_key, pw.level, pw.extra_uses, w.base_uses, w.max_uses
     FROM player_weapons pw JOIN weapons w USING (weapon_key)
     WHERE pw.player_id=ANY($1::uuid[]) AND pw.weapon_key IN ('bazooka', 'grenade', 'teleport_grenade', 'shotgun', 'uzi')
     ORDER BY pw.weapon_key`, [[creator_id, opponent_id]],
  );
  // The composite foreign key on player_weapons guarantees each owned level exists in weapon_levels.
  const creator = rows.filter(row => row.player_id === creator_id);
  const opponent = rows.filter(row => row.player_id === opponent_id);
  return {
    loadouts: [ownedWeapons(creator), opponent_id ? ownedWeapons(opponent) : {}],
    teleportStock: [teleportUses(creator), teleportUses(opponent)],
  };
}

async function inspectDuelBusy(db: PoolClient, id: string) {
  const { rows } = await db.query<DuelParticipants & { battle_id: string | null;
    busy_creator: string | null; busy_opponent: string | null }>(`
    SELECT i.creator_id, i.opponent_id, active.battle_id,
      active.player_1_id AS busy_creator, active.player_2_id AS busy_opponent
    FROM duel_invites i
    LEFT JOIN active_battles active ON active.battle_id <> i.battle_id
      AND (active.player_1_id IN (i.creator_id, i.opponent_id) OR active.player_2_id IN (i.creator_id, i.opponent_id))
    WHERE i.battle_id=$1 AND i.expires_at>clock_timestamp()
      AND NOT EXISTS (SELECT 1 FROM active_battles a WHERE a.battle_id=i.battle_id)
      AND NOT EXISTS (SELECT 1 FROM battle_history h WHERE h.battle_id=i.battle_id)`, [id]);
  const invite = rows[0];
  if (!invite) return { expired: true } as const;
  const busy = [invite.creator_id, invite.opponent_id].map(player => player && rows.find(row =>
    player === row.busy_creator || player === row.busy_opponent)?.battle_id);
  return { busy };
}

export async function loadDuelArsenal(pool: Pool, id: string): Promise<ArsenalResult> {
  const { rows: [invite] } = await pool.query<DuelParticipants>(
    `SELECT creator_id, opponent_id FROM duel_invites i
     WHERE i.battle_id=$1 AND i.expires_at>clock_timestamp()
       AND NOT EXISTS (SELECT 1 FROM active_battles a WHERE a.battle_id=i.battle_id)
       AND NOT EXISTS (SELECT 1 FROM battle_history h WHERE h.battle_id=i.battle_id)`, [id],
  );
  if (!invite) return { expired: true };
  return { arsenal: await readArsenal(pool, invite) };
}

function sameArsenal(left: DuelArsenal, right: DuelArsenal) {
  return left.teleportStock.every((stock, slot) => stock === right.teleportStock[slot]) &&
    left.loadouts.every((levels, slot) => {
      const other = right.loadouts[slot];
      const entries = Object.entries(levels);
      return entries.length === Object.keys(other).length &&
        entries.every(([weapon, level]) => other[weapon as keyof typeof other] === level);
    });
}

export function startDuel(pool: Pool, { id, attemptId, processId, arsenal: agreed }: StartRequest,
  canStart: () => Promise<boolean>): Promise<StartResult> {
  return duelTransaction(pool, async db => {
    const { rows: [invite] } = await db.query<DuelParticipants>(`
      SELECT creator_id, opponent_id FROM duel_invites
      WHERE battle_id=$1 FOR UPDATE`, [id]);
    if (!invite) return { expired: true };
    if (invite.opponent_id) {
      // Shared participants serialize starts regardless of their slot in either duel.
      const profiles = await lockDuelPlayers(db, [invite.creator_id, invite.opponent_id]);
      if (profiles.some(profile => profile.banned || profile.provider !== 'max')) return { expired: true };
    }
    const occupancy = await inspectDuelBusy(db, id);
    if (occupancy.expired) return { expired: true };
    const { busy } = occupancy;
    if (!invite.opponent_id || busy.some(Boolean)) return { busy };
    const arsenal = await readArsenal(db, invite);
    if (!sameArsenal(arsenal, agreed)) return { arsenal };
    const { rows: health } = await db.query<{ id: string; max_hp: number }>(`
      SELECT p.id, rank.max_hp
      FROM players p
      JOIN LATERAL (
        SELECT max_hp FROM ranks WHERE min_xp <= p.xp ORDER BY min_xp DESC LIMIT 1
      ) rank ON true
      WHERE p.id=ANY($1::uuid[])`, [[invite.creator_id, invite.opponent_id]]);
    const creatorHealth = health.find(player => player.id === invite.creator_id);
    const opponentHealth = health.find(player => player.id === invite.opponent_id);
    if (!creatorHealth || !opponentHealth) throw Error('Ранг участника дуэли недоступен.');
    // Check readiness after waiting for the invite and player locks.
    if (!await canStart()) return { busy: [] };
    const started = await db.query(`
      INSERT INTO active_battles (battle_id, mode, map_id, player_1_id, player_2_id, started_at, start_attempt_id, process_id)
      SELECT battle_id, 'friend', map_id, creator_id, opponent_id, clock_timestamp(), $2, $3
      FROM duel_invites WHERE battle_id=$1 AND expires_at>clock_timestamp()`, [id, attemptId, processId]);
    if (started.rowCount !== 1) return { expired: true };
    return { id, attemptId, processId, arsenal, fighterMaxHp: [creatorHealth.max_hp, opponentHealth.max_hp] };
  });
}

export function cancelDuelStart(pool: Pool, { id, attemptId, processId }: BattleAttempt, canCancel: () => Promise<boolean>) {
  return duelTransaction(pool, async db => {
    await db.query('SELECT battle_id FROM duel_invites WHERE battle_id=$1 FOR UPDATE', [id]);
    const active = await db.query('SELECT battle_id FROM active_battles WHERE battle_id=$1 FOR UPDATE', [id]);
    if (!await canCancel()) return false;
    if (!active.rowCount) return true;
    const removed = await db.query(`
      DELETE FROM active_battles WHERE battle_id=$1 AND start_attempt_id=$2 AND process_id=$3
        AND NOT EXISTS (SELECT 1 FROM battle_history WHERE battle_id=$1)`, [id, attemptId, processId]);
    return removed.rowCount === 1;
  });
}
