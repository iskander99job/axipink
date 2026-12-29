import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { schemaErrorDescription, withDatabaseMaintenance } from './database';
import { createDrizzleClient } from './drizzle-client';

const migrationsFolder = fileURLToPath(new URL('./drizzle/', import.meta.url));

try {
  await withDatabaseMaintenance((client) => migrate(createDrizzleClient(client), { migrationsFolder }));
  console.log('[postgres] Миграции Drizzle завершены.');
} catch (error) {
  console.error(`[postgres] Не удалось применить миграции Drizzle. ${schemaErrorDescription(error)}`);
  process.exitCode = 1;
}
