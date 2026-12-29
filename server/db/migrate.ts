import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { schemaErrorDescription, withDatabaseMaintenance } from './database';
import { createDrizzleClient } from './drizzle-client';
import { checkMigrationHistory, migrationConfig } from './migration-history';

try {
  await withDatabaseMaintenance(async (client) => {
    if (await checkMigrationHistory(client, false)) return;
    await migrate(createDrizzleClient(client), migrationConfig);
    await checkMigrationHistory(client);
  });
  console.log('[postgres] Схема актуальна.');
} catch (error) {
  console.error(`[postgres] Не удалось применить или проверить миграции. ${schemaErrorDescription(error)}`);
  process.exitCode = 1;
}
