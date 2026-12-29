import { sql } from 'drizzle-orm';
import { starterFighter } from '../../src/network/fighters-api';
import { SchemaError } from './database';
import type { Database } from './drizzle-client';

export const starterWeapon = { weaponKey: 'bazooka', level: 1 };

export async function assertStarterCatalogs(db: Pick<Database, 'execute'>) {
  const { rows: [catalogs] } = await db.execute<{ ready: boolean }>(sql`
    SELECT
      EXISTS (SELECT 1 FROM ranks WHERE min_xp = 0)
      AND EXISTS (
        SELECT 1 FROM weapon_levels
        WHERE weapon_key = ${starterWeapon.weaponKey} AND level = ${starterWeapon.level}
      )
      AND EXISTS (
        SELECT 1 FROM fighter_skins
        WHERE fighter_key = ${starterFighter.fighterKey} AND number = ${starterFighter.skin}
      )
      AND NOT EXISTS (
        SELECT 1 FROM fighters f WHERE NOT EXISTS (
          SELECT 1 FROM fighter_skins s WHERE s.fighter_key = f.fighter_key AND s.number = 1
        )
      ) AS ready
  `);
  if (!catalogs.ready) {
    throw new SchemaError('Не хватает стартовых данных каталогов. Проверьте каталоги и выполните npm run db:seed.');
  }
}
