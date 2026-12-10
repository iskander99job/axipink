import { matchMaker } from '@colyseus/core';
import type { Pool } from 'pg';
import type { BattleSnapshot, MatchInfo, TerrainUpdate } from '../src/network/protocol';

import { duelConfig } from '../src/network/duel-config';

export interface DuelCheckpoint {
  info: MatchInfo;
  snapshot: BattleSnapshot;
  terrain: TerrainUpdate;
}

export const creatorRoom = 'creator-duel';
const rooms = new Map<string, Promise<Awaited<ReturnType<typeof matchMaker.createRoom>>>>();

const returns = new Map<string, number>();
export function rememberDisconnect(id: string, slot: number) {
  const key = id + ':' + slot;
  const timeout = duelConfig.reconnectSeconds * 1000;
  const deadline = Date.now() + timeout;
  returns.set(key, deadline);
  setTimeout(() => { if (returns.get(key) === deadline) returns.delete(key); }, timeout).unref();
}
export function canReturn(id: string, slot: number) { return (returns.get(id + ':' + slot) ?? 0) > Date.now(); }
export function clearReturn(id: string, slot: number) { returns.delete(id + ':' + slot); }

export async function markDuelsForRestart(pool: Pool) {
  await pool.query(`UPDATE duel_invites SET resume_after_restart=true
    WHERE battle_id=ANY($1::uuid[]) AND started_at IS NOT NULL
    AND battle_snapshot->'snapshot'->'result' IS NULL`, [[...rooms.keys()]]);
}

export async function restoreRestartedDuels(pool: Pool) {
  const { rows } = await pool.query(`UPDATE duel_invites SET resume_after_restart=false
    WHERE resume_after_restart AND battle_snapshot->'snapshot'->'result' IS NULL RETURNING battle_id`);
  for (const { battle_id } of rows) {
    rememberDisconnect(battle_id, 0);
    rememberDisconnect(battle_id, 1);
  }
}

export function releaseCreatorRoom(id: string) { rooms.delete(id); }

export async function reserveCreatorRoom(id: string, slot: number) {
  let room = rooms.get(id);
  if (!room) {
    room = matchMaker.createRoom(creatorRoom, { inviteId: id }).catch(error => {
      rooms.delete(id);
      throw error;
    });
    rooms.set(id, room);
  }
  return matchMaker.reserveSeatFor(await room, {}, { slot });
}

export async function loadCreatorDuel(pool: Pool, id: string) {
  const { rows: [row] } = await pool.query(
    `SELECT i.expires_at, i.started_at, i.battle_snapshot, p.nickname, p.xp, p.avatar_url, r.nickname AS rival,
      r.xp AS rival_xp, r.avatar_url AS rival_avatar
     FROM duel_invites i JOIN players p ON p.id=i.creator_id
     LEFT JOIN players r ON r.id=i.opponent_id WHERE i.battle_id=$1
     AND (i.started_at IS NOT NULL OR i.expires_at>now())`, [id]);
  if (!row) throw Error('Матч уже недействителен.');
  return {
    expiresAt: row.started_at ? undefined : Number(row.expires_at),
    saved: row.battle_snapshot as DuelCheckpoint | null,
    profiles: [
      { name: row.nickname, xp: row.xp, avatarUrl: row.avatar_url },
      { name: row.rival ?? 'Соперник', xp: row.rival_xp ?? 100, avatarUrl: row.rival_avatar },
    ],
  };
}
