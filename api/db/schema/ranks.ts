import { sql } from 'drizzle-orm';
import { check, integer, pgTable, text, varchar } from 'drizzle-orm/pg-core';

export const ranks = pgTable('ranks', {
  id: integer('id').primaryKey(),
  code: text('code').notNull().unique('ranks_code_key'),
  nameEn: text('name_en').notNull(),
  nameRu: text('name_ru').notNull(),
  minXp: integer('min_xp').notNull().unique('ranks_min_xp_key'),
  maxHp: integer('max_hp').notNull(),
  icon: varchar('icon'),
}, (table) => [
  check('ranks_min_xp_check', sql`${table.minXp} >= 0`),
  check('ranks_max_hp_check', sql`${table.maxHp} > 0`),
]);
