import { fileURLToPath } from 'node:url';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import type { Pool, PoolClient } from 'pg';
import { SchemaError } from './database';

export const migrationConfig = {
  migrationsFolder: fileURLToPath(new URL('./drizzle/', import.meta.url)),
};

const historyMismatch = 'История Drizzle расходится с файлами миграций. Сверьте версию проекта и БД.';

function migrationFiles() {
  let files: ReturnType<typeof readMigrationFiles>;
  try {
    files = readMigrationFiles(migrationConfig);
  } catch {
    throw new SchemaError('Не удалось прочитать миграции Drizzle. Проверьте комплектность файлов проекта.');
  }
  if (!files.length || files.some(({ folderMillis }, i) =>
    !Number.isSafeInteger(folderMillis) || folderMillis <= (files[i - 1]?.folderMillis ?? 0))) {
    throw new SchemaError(historyMismatch);
  }
  return files;
}

export async function checkMigrationHistory(db: Pool | PoolClient, requireComplete = true) {
  const files = migrationFiles();
  const { rows: [journal] } = await db.query<{ exists: boolean }>(
    "SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS exists",
  );
  const applied = journal.exists
    ? (await db.query<{ id: number; hash: string; created_at: string | null }>(
        'SELECT id, hash, created_at::text FROM drizzle.__drizzle_migrations ORDER BY id',
      )).rows
    : [];

  if (applied.some(({ id, hash, created_at }, i) => {
    const file = files[i];
    return !file || id <= (applied[i - 1]?.id ?? 0)
      || hash !== file.hash || created_at !== String(file.folderMillis);
  })) {
    throw new SchemaError(historyMismatch);
  }
  if (applied.length === 0) {
    const { rows: [existing] } = await db.query<{ present: boolean }>(`
      SELECT EXISTS (
        SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname IN ('public', current_schema())
          AND c.relname IN ('schema_migrations', 'network_battles', 'network_battle_participants',
            'active_battles', 'battle_history', 'duel_invites', 'fighter_skins', 'fighters', 'player_fighter_skins', 'player_fighters',
            'player_weapons', 'players', 'ranks', 'weapon_levels', 'weapons')
      ) AS present`);
    if (existing.present) {
      throw new SchemaError('В БД уже есть таблицы проекта без истории Drizzle. Выберите новую пустую БД через PGDATABASE.');
    }
  }

  const complete = applied.length === files.length;
  if (requireComplete && !complete) {
    throw new SchemaError('Есть неприменённые миграции Drizzle. Выполните npm run db:migrate.');
  }
  return complete;
}
