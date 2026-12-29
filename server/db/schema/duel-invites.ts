import { sql } from 'drizzle-orm';
import { check, index, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import type { DuelResult } from '../../../src/network/duel-config';
import { players } from './players';

export const duelInvites = pgTable('duel_invites', {
  battleId: uuid('battle_id').primaryKey().defaultRandom(),
  mapId: text('map_id').notNull(),
  creatorId: uuid('creator_id').notNull().references(() => players.id),
  opponentId: uuid('opponent_id').references(() => players.id),
  startedAt: timestamp('started_at', { withTimezone: true }),
  battleResult: jsonb('battle_result').$type<DuelResult>(),
  code: text('code').notNull().unique('duel_invites_code_key'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
}, (table) => [
  check('duel_invites_opponent_id_check', sql`${table.opponentId} <> ${table.creatorId}`),
  check('duel_invites_code_check', sql`${table.code} ~ '^duel_[0-9a-f]{32}$'`),
  index('duel_invites_creator_expiry').on(table.creatorId, table.expiresAt),
]);
