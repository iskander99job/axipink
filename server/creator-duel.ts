import { hasWeaponLevel } from '../src/weapon-catalog';
import { ownedWeapons, teleportUses, type BattleInventoryItem } from '../src/weapon-config';
import { matchMaker } from '@colyseus/core';
import type { Pool, PoolClient } from 'pg';
import { checkoutDuelClient, lockDuelPlayers, saveDuelResult } from './db/duel-storage';
import { databaseErrorCode } from './db/database';
import type { CreatorRoom } from './duel-room';
import type { DuelArsenal } from '../src/network/protocol';
import type { DuelProfile, SeatRequest, SeatResult } from './game-control-types';

import { duelConfig, interruptedDuel, type DuelResult } from '../src/network/duel-config';

export const creatorRoom = 'creator-duel';
const rooms = new Map<string, Promise<Awaited<ReturnType<typeof matchMaker.createRoom>>>>();

const returns = new Map<string, number>();
export function rememberDisconnect(id: string, slot: number) {
  const key = id + ':' + slot;
  if (returns.has(key)) return;
  const timeout = duelConfig.reconnectSeconds * 1000;
  const deadline = Date.now() + timeout;
  returns.set(key, deadline);
}
export function returnDeadline(id: string, slot: number) { return returns.get(id + ':' + slot); }
export function canReturn(id: string, slot: number) { return (returns.get(id + ':' + slot) ?? 0) > Date.now(); }
export function clearReturn(id: string, slot: number) { returns.delete(id + ':' + slot); }

const interruption = { kind: interruptedDuel, winnerSlot: null } satisfies DuelResult;
const failedSaves = new Set<string>();

async function interruptActiveDuels(pool: Pool, ids?: readonly string[]) {
  const { rows } = await pool.query<{ battle_id: string }>(
    'SELECT battle_id FROM active_battles WHERE $1::uuid[] IS NULL OR battle_id=ANY($1::uuid[]) ORDER BY battle_id',
    [ids ?? null],
  );
  for (const { battle_id } of rows) {
    await saveDuelResult(pool, battle_id, interruptedDuel, interruption);
  }
}

export function interruptUnfinishedDuels(pool: Pool) {
  return interruptActiveDuels(pool);
}

// Only the room that exhausted both saves may flag its match. A missing local
// room alone says nothing about a battle running on another server.
export function markFailedSave(id: string) {
  failedSaves.add(id);
}

let flushing: Promise<void> | undefined;
export function interruptFailedSaves(pool: Pool) {
  if (flushing || !failedSaves.size) return flushing;
  const ids = [...failedSaves];
  // A timed-out save may have committed the result and rewards already.
  flushing = interruptActiveDuels(pool, ids)
    .then(() => { for (const id of ids) failedSaves.delete(id); })
    .catch(error => console.error(`Ошибка технического завершения дуэлей (${databaseErrorCode(error)}).`))
    .finally(() => { flushing = undefined; });
  return flushing;
}

type FailedStart = { battleId: string; attemptId: string; running?: Promise<void> };
const failedStarts = new Map<string, FailedStart>();

function reconcileFailedStart(pool: Pool, key: string, job: FailedStart) {
  if (failedStarts.get(key) !== job) return;
  const { battleId, attemptId } = job;
  const context = { battle_id: battleId, start_attempt_id: attemptId };
  job.running ??= saveDuelResult(pool, battleId, interruptedDuel, interruption, attemptId)
    .then(outcome => {
      console.info('Сверка старта дуэли', { ...context, outcome: outcome === 'confirmed' ? 'interrupted' : outcome });
      failedStarts.delete(key);
    })
    .catch(error => {
      console.error('Сверка старта дуэли', { ...context, outcome: 'retry', code: databaseErrorCode(error) });
    })
    .finally(() => { job.running = undefined; });
  return job.running;
}

export function queueFailedDuelStart(pool: Pool, battleId: string, attemptId: string) {
  const key = battleId + ':' + attemptId;
  if (failedStarts.has(key)) return;
  const job = { battleId, attemptId };
  failedStarts.set(key, job);
  void reconcileFailedStart(pool, key, job);
}

export async function reconcileFailedDuelStarts(pool: Pool) {
  for (const [key, job] of [...failedStarts]) {
    await reconcileFailedStart(pool, key, job);
  }
}

const pendingBattleWrites = new Set<Promise<void>>();

export function trackBattleWrite(write: Promise<void>) {
  pendingBattleWrites.add(write);
  const completed = () => { pendingBattleWrites.delete(write); };
  void write.then(completed, completed);
  return write;
}

export async function drainBattleWrites(pool: Pool) {
  await Promise.allSettled(pendingBattleWrites);
  await Promise.all([interruptFailedSaves(pool), reconcileFailedDuelStarts(pool)]);
}

export async function surrenderCreatorDuel(id: string, slot: number) {
  const room = matchMaker.getLocalRoomById(id) as CreatorRoom | undefined;
  await room?.surrenderFromLobby(slot);
}

export function releaseCreatorRoom(id: string) { rooms.delete(id); clearReturn(id, 0); clearReturn(id, 1); }

function getRoom(id: string) {
  const existing = rooms.get(id);
  if (existing) return existing;
  const room = matchMaker.createRoom(creatorRoom, { inviteId: id }).catch(error => {
    if (rooms.get(id) === room) rooms.delete(id);
    throw error;
  });
  rooms.set(id, room);
  return room;
}

export class ReturnExpiredError extends Error {}

export async function reserveCreatorRoom({ id, slot, profile, started }: SeatRequest): Promise<SeatResult> {
  const deadline = returnDeadline(id, slot);
  if (deadline !== undefined && deadline <= Date.now()) return { error: 'return_expired' };
  const listing = await (started ? rooms.get(id) : getRoom(id));
  if (!listing) return { error: 'room_missing' };
  const room = matchMaker.getLocalRoomById(listing.roomId) as CreatorRoom | undefined;
  if (!room) return { error: 'room_missing' };
  try {
    const seat = await room.reserveParticipant(listing, slot, profile);
    return seat ? { seat } : { error: 'duel_already_open' };
  } catch (error) {
    if (error instanceof ReturnExpiredError) return { error: 'return_expired' };
    throw error;
  }
}

export async function loadCreatorDuel(pool: Pool, id: string): Promise<{
  expiresAt: number; mapId: string; profiles: DuelProfile[];
}> {
  const { rows: [row] } = await pool.query(
    `SELECT i.expires_at, i.map_id, p.nickname, p.xp, p.avatar_url, r.nickname AS rival,
      r.xp AS rival_xp, r.avatar_url AS rival_avatar
     FROM duel_invites i JOIN players p ON p.id=i.creator_id
     LEFT JOIN players r ON r.id=i.opponent_id
     WHERE i.battle_id=$1 AND i.expires_at>clock_timestamp()
       AND NOT EXISTS (SELECT 1 FROM active_battles a WHERE a.battle_id=i.battle_id)
       AND NOT EXISTS (SELECT 1 FROM battle_history h WHERE h.battle_id=i.battle_id)`, [id]);
  if (!row) throw Error('Матч уже недействителен.');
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
    loadouts: [ownedWeapons(creator), opponent_id ? ownedWeapons(opponent) : {}],
    teleportStock: [teleportUses(creator), teleportUses(opponent)],
  };
}

export async function readDuelArsenal(pool: Pool, id: string) {
  const { rows: [invite] } = await pool.query<DuelParticipants>(
    `SELECT COALESCE(a.player_1_id, i.creator_id) AS creator_id,
       COALESCE(a.player_2_id, i.opponent_id) AS opponent_id
     FROM duel_invites i LEFT JOIN active_battles a USING (battle_id)
     WHERE i.battle_id=$1 AND (a.battle_id IS NOT NULL OR i.expires_at>clock_timestamp())
       AND NOT EXISTS (SELECT 1 FROM battle_history h WHERE h.battle_id=i.battle_id)`, [id],
  );
  if (!invite) throw Error('Матч уже недействителен.');
  return readArsenal(pool, invite);
}

export async function inspectDuelBusy(db: Pool | PoolClient, id: string) {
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

export type DuelStartAttempt = {
  readonly id: string;
  phase: 'before_commit' | 'commit_pending' | 'committed';
};

export async function inspectDuelStart(pool: Pool, id: string, attempt: DuelStartAttempt, current: () => boolean,
  confirmed: (arsenal: DuelArsenal) => boolean) {
  const { db, release } = await checkoutDuelClient(pool);
  try {
    await db.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const { rows: [invite] } = await db.query<DuelParticipants>(`
      SELECT creator_id, opponent_id FROM duel_invites
      WHERE battle_id=$1 FOR UPDATE`, [id]);
    if (!invite) return { expired: true };
    const participants = [invite.creator_id, invite.opponent_id];
    if (invite.opponent_id) {
      // Shared participants serialize starts regardless of their slot in either duel.
      const profiles = await lockDuelPlayers(db, [invite.creator_id, invite.opponent_id]);
      if (profiles.some(profile => profile.banned || profile.provider !== 'max')) return { expired: true };
    }
    const occupancy = await inspectDuelBusy(db, id);
    if (occupancy.expired) return occupancy;
    const { busy } = occupancy;
    if (!invite.opponent_id || busy.some(Boolean) || !current()) return { busy };
    const arsenal = await readArsenal(db, invite);
    if (!current()) return { busy };
    if (!arsenal) return { unsupportedWeapons: true };
    if (!confirmed(arsenal)) return { busy, arsenal };
    const { rows: health } = await db.query<{ id: string; max_hp: number }>(`
      SELECT p.id, rank.max_hp
      FROM players p
      JOIN LATERAL (
        SELECT max_hp FROM ranks WHERE min_xp <= p.xp ORDER BY min_xp DESC LIMIT 1
      ) rank ON true
      WHERE p.id=ANY($1::uuid[])`, [participants]);
    if (!current() || !confirmed(arsenal)) return { busy, arsenal };
    const creatorHealth = health.find(player => player.id === invite.creator_id);
    const opponentHealth = health.find(player => player.id === invite.opponent_id);
    if (!creatorHealth || !opponentHealth) throw Error('Ранг участника дуэли недоступен.');
    const fighterMaxHp = [creatorHealth.max_hp, opponentHealth.max_hp] as const;
    const started = await db.query(`
      INSERT INTO active_battles (battle_id, mode, map_id, player_1_id, player_2_id, started_at, start_attempt_id)
      SELECT battle_id, 'friend', map_id, creator_id, opponent_id, clock_timestamp(), $2
      FROM duel_invites WHERE battle_id=$1 AND expires_at>clock_timestamp()`, [id, attempt.id]);
    if (started.rowCount !== 1) return { expired: true };
    if (!current() || !confirmed(arsenal)) return { busy, arsenal };
    attempt.phase = 'commit_pending';
    const commit = await db.query('COMMIT');
    if (commit.command === 'ROLLBACK') attempt.phase = 'before_commit';
    if (commit.command !== 'COMMIT') throw Error('Старт дуэли не зафиксирован.');
    attempt.phase = 'committed';
    return { busy, arsenal, fighterMaxHp };
  } finally {
    // When the COMMIT reply is lost, close the connection and let reconciliation
    // determine the outcome after locking the invitation on another session.
    let discard = attempt.phase === 'commit_pending';
    try { if (attempt.phase === 'before_commit') await db.query('ROLLBACK'); }
    catch (error) { discard = true; throw error; }
    finally { release(discard); }
  }
}
