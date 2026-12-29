import { schemaErrorDescription, withDatabaseMaintenance } from './database';
import { createDrizzleClient } from './drizzle-client';
import { checkMigrationHistory } from './migration-history';
import { syncCatalogs } from './seeds/sync';

try {
  const changes = await withDatabaseMaintenance(async (client) => {
    await checkMigrationHistory(client);
    return syncCatalogs(createDrizzleClient(client));
  });
  const summary = Object.entries(changes).map(([table, count]) => `${table}: ${count}`).join(', ');
  console.log(`[postgres] Каталоги синхронизированы. Вставлено или обновлено строк: ${summary}.`);
} catch (error) {
  console.error(`[postgres] Не удалось синхронизировать каталоги. ${schemaErrorDescription(error)}`);
  process.exitCode = 1;
}
