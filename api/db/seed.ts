import { schemaErrorDescription, withDatabaseMaintenance } from './database';
import { createDrizzleClient } from './drizzle-client';
import { fighters, fighterSkins, ranks, weapons, weaponLevels } from './schema';
import { fightersSeed, fighterSkinsSeed } from './seeds/fighters';
import { ranksSeed } from './seeds/ranks';
import { weaponsSeed, weaponLevelsSeed } from './seeds/weapons';

try {
  await withDatabaseMaintenance((client) => createDrizzleClient(client).transaction(async (tx) => {
    await tx.insert(ranks).values(ranksSeed);
    await tx.insert(weapons).values(weaponsSeed);
    await tx.insert(weaponLevels).values(weaponLevelsSeed);
    await tx.insert(fighters).values(fightersSeed);
    await tx.insert(fighterSkins).values(fighterSkinsSeed);
  }));
  console.log('[postgres] Каталоги заполнены.');
} catch (error) {
  console.error(`[postgres] Не удалось заполнить каталоги. ${schemaErrorDescription(error)}`);
  process.exitCode = 1;
}
