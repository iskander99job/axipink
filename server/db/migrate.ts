import { assertSchema, createPool, migrate, schemaErrorDescription } from './database';

const pool = createPool('migration');
try {
  await migrate(pool);
  await assertSchema(pool);
  console.log('[postgres] Схема актуальна.');
} catch (error) {
  console.error(`[postgres] Не удалось применить или проверить миграции. ${schemaErrorDescription(error)}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
