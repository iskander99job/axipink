import { sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { starterFighter } from '../../../src/network/fighters-api';
import { SchemaError } from '../database';
import type { Database } from '../drizzle-client';
import { fighters, fighterSkins, ranks, weapons, weaponLevels } from '../schema';
import { assertStarterCatalogs, starterWeapon } from '../starter-catalogs';
import { fightersSeed, fighterSkinsSeed } from './fighters';
import { ranksSeed } from './ranks';
import { weaponsSeed, weaponLevelsSeed } from './weapons';

function uniqueKeys<T>(catalog: string, keys: T[]) {
  const distinct = new Set(keys);
  if (distinct.size !== keys.length) throw new SchemaError(`Повторяющийся ключ в каталоге ${catalog}.`);
  return distinct;
}

function validateSeeds() {
  const rankIds = uniqueKeys('ranks.id', ranksSeed.map((row) => row.id));
  uniqueKeys('ranks.code', ranksSeed.map((row) => row.code));
  uniqueKeys('ranks.min_xp', ranksSeed.map((row) => row.minXp));
  const weaponKeys = uniqueKeys('weapons', weaponsSeed.map((row) => row.weaponKey));
  const fighterKeys = uniqueKeys('fighters', fightersSeed.map((row) => row.fighterKey));
  uniqueKeys('weapon_levels', weaponLevelsSeed.map((row) => JSON.stringify([row.weaponKey, row.level])));
  uniqueKeys('fighter_skins', fighterSkinsSeed.map((row) => JSON.stringify([row.fighterKey, row.number])));

  if (weaponLevelsSeed.some((row) => !weaponKeys.has(row.weaponKey)) ||
      fighterSkinsSeed.some((row) => !fighterKeys.has(row.fighterKey)) ||
      [...weaponLevelsSeed, ...fightersSeed, ...fighterSkinsSeed].some((row) => !rankIds.has(row.minRankId))) {
    throw new SchemaError('В начальных каталогах найдена ссылка на отсутствующую запись.');
  }
  if (!ranksSeed.some((row) => row.minXp === 0) ||
      !weaponLevelsSeed.some((row) => row.weaponKey === starterWeapon.weaponKey && row.level === starterWeapon.level) ||
      !fighterKeys.has(starterFighter.fighterKey)) {
    throw new SchemaError('В начальных каталогах отсутствует стартовый ранг, оружие или раса.');
  }
  const baseSkins = new Set(fighterSkinsSeed.filter((row) => row.number === 1 && row.priceCoins === 0
    && row.minRankId === 1).map((row) => row.fighterKey));
  if (fightersSeed.some((row) => !baseSkins.has(row.fighterKey))) {
    throw new SchemaError('Для каждой расы нужен бесплатный базовый скин №1.');
  }
}

function excluded(column: AnyPgColumn) {
  return sql`excluded.${sql.identifier(column.name)}`;
}

function changed(...columns: AnyPgColumn[]) {
  return sql`ROW(${sql.join(columns, sql`, `)}) IS DISTINCT FROM ROW(${sql.join(columns.map(excluded), sql`, `)})`;
}

export async function syncCatalogs(db: Database) {
  validateSeeds();
  return db.transaction(async (tx) => {
    const rankChanges = await tx.insert(ranks).values(ranksSeed).onConflictDoUpdate({
      target: ranks.id,
      set: {
        code: excluded(ranks.code),
        nameEn: excluded(ranks.nameEn),
        nameRu: excluded(ranks.nameRu),
        minXp: excluded(ranks.minXp),
        maxHp: excluded(ranks.maxHp),
        icon: excluded(ranks.icon),
      },
      setWhere: changed(ranks.code, ranks.nameEn, ranks.nameRu, ranks.minXp, ranks.maxHp, ranks.icon),
    });
    const weaponChanges = await tx.insert(weapons).values(weaponsSeed).onConflictDoUpdate({
      target: weapons.weaponKey,
      set: {
        baseUses: excluded(weapons.baseUses),
        maxUses: excluded(weapons.maxUses),
        extraUsePriceCoins: excluded(weapons.extraUsePriceCoins),
      },
      setWhere: changed(weapons.baseUses, weapons.maxUses, weapons.extraUsePriceCoins),
    });
    const levelChanges = await tx.insert(weaponLevels).values(weaponLevelsSeed).onConflictDoUpdate({
      target: [weaponLevels.weaponKey, weaponLevels.level],
      set: { priceCoins: excluded(weaponLevels.priceCoins), minRankId: excluded(weaponLevels.minRankId) },
      setWhere: changed(weaponLevels.priceCoins, weaponLevels.minRankId),
    });
    const fighterChanges = await tx.insert(fighters).values(fightersSeed).onConflictDoUpdate({
      target: fighters.fighterKey,
      set: {
        name: excluded(fighters.name),
        priceCoins: excluded(fighters.priceCoins),
        minRankId: excluded(fighters.minRankId),
      },
      setWhere: changed(fighters.name, fighters.priceCoins, fighters.minRankId),
    });
    const skinChanges = await tx.insert(fighterSkins).values(fighterSkinsSeed).onConflictDoUpdate({
      target: [fighterSkins.fighterKey, fighterSkins.number],
      set: {
        name: excluded(fighterSkins.name),
        priceCoins: excluded(fighterSkins.priceCoins),
        minRankId: excluded(fighterSkins.minRankId),
      },
      setWhere: changed(fighterSkins.name, fighterSkins.priceCoins, fighterSkins.minRankId),
    });
    await assertStarterCatalogs(tx);
    return {
      ranks: rankChanges.rowCount,
      weapons: weaponChanges.rowCount,
      weapon_levels: levelChanges.rowCount,
      fighters: fighterChanges.rowCount,
      fighter_skins: skinChanges.rowCount,
    };
  });
}
