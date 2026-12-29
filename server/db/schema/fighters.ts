import { sql } from 'drizzle-orm';
import { boolean, check, foreignKey, integer, pgTable, primaryKey, text, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { players } from './players';
import { ranks } from './ranks';

export const fighters = pgTable('fighters', {
  fighterKey: text('fighter_key').primaryKey(),
  name: text('name').notNull(),
  priceCoins: integer('price_coins').notNull(),
  minRankId: integer('min_rank_id').notNull().references(() => ranks.id),
}, (table) => [
  check('fighters_price_coins_check', sql`${table.priceCoins} >= 0`),
]);

export const fighterSkins = pgTable('fighter_skins', {
  fighterKey: text('fighter_key').notNull().references(() => fighters.fighterKey),
  number: integer('number').notNull(),
  name: text('name').notNull(),
  priceCoins: integer('price_coins').notNull(),
  minRankId: integer('min_rank_id').notNull().references(() => ranks.id),
}, (table) => [
  primaryKey({ name: 'fighter_skins_pkey', columns: [table.fighterKey, table.number] }),
  check('fighter_skins_number_check', sql`${table.number} > 0`),
  check('fighter_skins_price_coins_check', sql`${table.priceCoins} >= 0`),
  check('fighter_skins_check', sql`${table.number} <> 1 OR (${table.priceCoins} = 0 AND ${table.minRankId} = 1)`),
]);

export const playerFighters = pgTable('player_fighters', {
  playerId: uuid('player_id').notNull().references(() => players.id, { onDelete: 'cascade' }),
  fighterKey: text('fighter_key').notNull().references(() => fighters.fighterKey),
  isSelected: boolean('is_selected').notNull().default(false),
}, (table) => [
  primaryKey({ name: 'player_fighters_pkey', columns: [table.playerId, table.fighterKey] }),
  uniqueIndex('player_fighters_selected_uidx').on(table.playerId).where(sql`${table.isSelected} = true`),
]);

export const playerFighterSkins = pgTable('player_fighter_skins', {
  playerId: uuid('player_id').notNull(),
  fighterKey: text('fighter_key').notNull(),
  number: integer('number').notNull(),
  isSelected: boolean('is_selected').notNull().default(false),
}, (table) => [
  primaryKey({ name: 'player_fighter_skins_pkey', columns: [table.playerId, table.fighterKey, table.number] }),
  foreignKey({
    name: 'player_fighter_skins_player_id_fighter_key_fkey',
    columns: [table.playerId, table.fighterKey],
    foreignColumns: [playerFighters.playerId, playerFighters.fighterKey],
  }).onDelete('cascade'),
  foreignKey({
    name: 'player_fighter_skins_fighter_key_number_fkey',
    columns: [table.fighterKey, table.number],
    foreignColumns: [fighterSkins.fighterKey, fighterSkins.number],
  }),
  check('player_fighter_skins_number_check', sql`${table.number} >= 1`),
  uniqueIndex('player_fighter_skins_selected_uidx')
    .on(table.playerId, table.fighterKey)
    .where(sql`${table.isSelected} = true`),
]);
