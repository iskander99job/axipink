import { sql } from 'drizzle-orm';
import { check, index, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import type { DuelResult } from '../../../shared/game/network/duel-config';
import { duelInvites } from './duel-invites';
import { players } from './players';

export type BattleFinishReason = 'victory' | 'draw' | 'surrender' | 'reconnect_timeout'
  | 'both_reconnect_timeout' | 'technical_interruption' | 'legacy_unknown';

function battleColumns() {
  return {
    battleId: uuid('battle_id').primaryKey().references(() => duelInvites.battleId),
    mode: text('mode').$type<'friend'>().notNull(),
    mapId: text('map_id').notNull(),
    player1Id: uuid('player_1_id').notNull().references(() => players.id),
    player2Id: uuid('player_2_id').notNull().references(() => players.id),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
  };
}

export const activeBattles = pgTable('active_battles', {
  ...battleColumns(),
  startAttemptId: uuid('start_attempt_id').notNull().defaultRandom(),
  processId: text('process_id').notNull(),
}, (table) => [
  index('active_battles_process_id_idx').on(table.processId),
  check('active_battles_mode_check', sql`${table.mode} = 'friend'`),
  check('active_battles_distinct_players', sql`${table.player1Id} <> ${table.player2Id}`),
]);

export const battleHistory = pgTable('battle_history', {
  ...battleColumns(),
  winnerId: uuid('winner_id'),
  finishReason: text('finish_reason').$type<BattleFinishReason>().notNull(),
  battleResult: jsonb('battle_result').$type<DuelResult>().notNull(),
  finishedAt: timestamp('finished_at', { withTimezone: true }).default(sql`clock_timestamp()`),
}, (table) => [
  check('battle_history_mode_check', sql`${table.mode} = 'friend'`),
  check('battle_history_distinct_players', sql`${table.player1Id} <> ${table.player2Id}`),
  check('battle_history_winner_check', sql`${table.winnerId} IN (${table.player1Id}, ${table.player2Id})`),
  check('battle_history_reason_check', sql`${table.finishReason} IN (
    'victory', 'draw', 'surrender', 'reconnect_timeout', 'both_reconnect_timeout', 'technical_interruption', 'legacy_unknown'
  )`),
]);
