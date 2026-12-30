import { sql } from 'drizzle-orm';
import { check, foreignKey, integer, pgTable, primaryKey, text, uuid } from 'drizzle-orm/pg-core';
import { players } from './players';
import { ranks } from './ranks';

export const weapons = pgTable('weapons', {
  weaponKey: text('weapon_key').primaryKey(),
  baseUses: integer('base_uses'),
  maxUses: integer('max_uses'),
  extraUsePriceCoins: integer('extra_use_price_coins'),
}, (table) => [
  check('weapons_base_uses_check', sql`${table.baseUses} = 1`),
  check('weapons_check', sql`
    (${table.baseUses} IS NULL AND ${table.maxUses} IS NULL AND ${table.extraUsePriceCoins} IS NULL) OR
    (${table.baseUses} IS NOT NULL AND ${table.maxUses} IS NOT NULL AND ${table.maxUses} > ${table.baseUses}
      AND ${table.extraUsePriceCoins} IS NOT NULL AND ${table.extraUsePriceCoins} > 0)
  `),
]);

export const weaponLevels = pgTable('weapon_levels', {
  weaponKey: text('weapon_key').notNull().references(() => weapons.weaponKey),
  level: integer('level').notNull(),
  priceCoins: integer('price_coins').notNull(),
  minRankId: integer('min_rank_id').notNull().references(() => ranks.id),
}, (table) => [
  primaryKey({ name: 'weapon_levels_pkey', columns: [table.weaponKey, table.level] }),
  check('weapon_levels_level_check', sql`${table.level} >= 1`),
  check('weapon_levels_price_coins_check', sql`${table.priceCoins} >= 0`),
]);

export const playerWeapons = pgTable('player_weapons', {
  playerId: uuid('player_id').notNull().references(() => players.id, { onDelete: 'cascade' }),
  weaponKey: text('weapon_key').notNull(),
  level: integer('level').notNull(),
  extraUses: integer('extra_uses').notNull().default(0),
}, (table) => [
  primaryKey({ name: 'player_weapons_pkey', columns: [table.playerId, table.weaponKey] }),
  foreignKey({
    name: 'player_weapons_weapon_key_level_fkey',
    columns: [table.weaponKey, table.level],
    foreignColumns: [weaponLevels.weaponKey, weaponLevels.level],
  }),
  check('player_weapons_extra_uses_check', sql`${table.extraUses} >= 0`),
]);
