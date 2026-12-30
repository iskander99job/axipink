import { hasWeaponLevel } from '../client/weapon-catalog';
import { ownedWeapons, teleportUses, type BattleInventoryItem } from '../shared/game/weapons/weapon-inventory';
import type { Pool, PoolClient } from 'pg';
import type { DuelArsenal } from '../shared/game/network/duel-arsenal';
import { duelTransaction, lockDuelPlayers } from './db/duel-storage';
import type { BattleAttempt, PreparationRequest, PreparationResult, RoomData, StartRequest, StartResult } from '../shared/backend/game-control-types';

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

async function readArsenal(db: Pool | PoolClient, { creator_id, opponent_id }: DuelParticipants): Promise<DuelArsenal | undefined> {
  const { rows } = await db.query<BattleInventoryItem & { player_id: string }>(
    `SELECT pw.player_id, pw.weapon_key, pw.level, pw.extra_uses, w.base_uses, w.max_uses
     FROM player_weapons pw JOIN weapons w USING (weapon_key)
     WHERE pw.player_id=ANY($1::uuid[]) AND pw.weapon_key IN ('bazooka', 'grenade', 'teleport_grenade', 'shotgun', 'uzi')
     ORDER BY pw.weapon_key`, [[creator_id, opponent_id]],
  );
  if (rows.some(({ weapon_key, level }) => !hasWeaponLevel(weapon_key, level))) return;
  const creator = rows.filter(row => row.player_id === creator_id);
  const opponent = rows.filter(row => row.player_id === opponent_id);
  return {
    loadouts: [ownedWeapons(creator, hasWeaponLevel), opponent_id ? ownedWeapons(opponent, hasWeaponLevel) : {}],
    teleportStock: [teleportUses(creator, hasWeaponLevel), teleportUses(opponent, hasWeaponLevel)],
  };
}

async function inspectDuelBusy(db: Pool | PoolClient, id: string) {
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
  return { busy, invite };
}

async function previewArsenal(pool: Pool, id: string): Promise<PreparationResult> {
  const { rows: [invite] } = await pool.query<DuelParticipants>(
    `SELECT COALESCE(a.player_1_id, i.creator_id) AS creator_id,
       COALESCE(a.player_2_id, i.opponent_id) AS opponent_id
     FROM duel_invites i LEFT JOIN active_battles a USING (battle_id)
     WHERE i.battle_id=$1 AND (a.battle_id IS NOT NULL OR i.expires_at>clock_timestamp())
       AND NOT EXISTS (SELECT 1 FROM battle_history h WHERE h.battle_id=i.battle_id)`, [id],
  );
  if (!invite) return { expired: true };
  const arsenal = await readArsenal(pool, invite);
  return arsenal ? { busy: [], arsenal } : { unsupportedWeapons: true };
}

export async function prepareDuel(pool: Pool, { id, mode }: PreparationRequest): Promise<PreparationResult> {
  if (mode === 'preview') return previewArsenal(pool, id);
  const occupancy = await inspectDuelBusy(pool, id);
  if (occupancy.expired) return { expired: true };
  const { busy, invite } = occupancy;
  if (mode === 'occupancy') return { busy };
  const arsenal = await readArsenal(pool, invite);
  return arsenal ? { busy, arsenal } : { unsupportedWeapons: true };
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

export function startDuel(pool: Pool, { id, attemptId, arsenal: agreed }: StartRequest,
  assertCurrent: () => void): Promise<StartResult> {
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
    if (!arsenal) return { unsupportedWeapons: true };
    if (!sameArsenal(arsenal, agreed)) return { busy, arsenal };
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
    const started = await db.query(`
      INSERT INTO active_battles (battle_id, mode, map_id, player_1_id, player_2_id, started_at, start_attempt_id)
      SELECT battle_id, 'friend', map_id, creator_id, opponent_id, clock_timestamp(), $2
      FROM duel_invites WHERE battle_id=$1 AND expires_at>clock_timestamp()`, [id, attemptId]);
    if (started.rowCount !== 1) return { expired: true };
    return { id, attemptId, arsenal, fighterMaxHp: [creatorHealth.max_hp, opponentHealth.max_hp] };
  }, assertCurrent);
}

export function cancelDuelStart(pool: Pool, { id, attemptId }: BattleAttempt, assertCurrent: () => void) {
  return duelTransaction(pool, async db => {
    await db.query('SELECT battle_id FROM duel_invites WHERE battle_id=$1 FOR UPDATE', [id]);
    await db.query('SELECT battle_id FROM active_battles WHERE battle_id=$1 FOR UPDATE', [id]);
    await db.query(`
      DELETE FROM active_battles WHERE battle_id=$1 AND start_attempt_id=$2
        AND NOT EXISTS (SELECT 1 FROM battle_history WHERE battle_id=$1)`, [id, attemptId]);
  }, assertCurrent);
}
