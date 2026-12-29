import { sql } from 'drizzle-orm';
import { boolean, check, integer, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';

export const players = pgTable('players', {
  id: uuid('id').primaryKey().defaultRandom(),
  provider: text('provider').notNull(),
  providerUserId: text('provider_user_id').notNull(),
  nickname: text('nickname').notNull(),
  avatarUrl: text('avatar_url'),
  xp: integer('xp').notNull().default(0),
  coins: integer('coins').notNull().default(0),
  banned: boolean('banned').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique('players_provider_provider_user_id_key').on(table.provider, table.providerUserId),
  check('players_xp_check', sql`${table.xp} >= 0`),
  check('players_coins_check', sql`${table.coins} >= 0`),
]);
