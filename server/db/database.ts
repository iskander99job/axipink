import { loadEnvFile } from 'node:process';
import pg from 'pg';

export class SchemaError extends Error {}

function positiveIntegerEnv(name: string, fallback: number) {
  const value = process.env[name];
  if (value === undefined) return fallback;

  const number = Number(value);
  // PostgreSQL statement_timeout and Node.js timers use signed 32-bit milliseconds.
  if (!/^\d+$/.test(value) || !Number.isInteger(number) || number < 1 || number > 2_147_483_647) {
    throw new SchemaError(`${name} должен быть целым числом от 1 до 2147483647.`);
  }
  return number;
}

export function createPool(mode: 'app' | 'game' | 'migration' = 'app') {
  try {
    loadEnvFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new SchemaError('Не удалось загрузить файл .env.');
    }
  }
  const migration = mode === 'migration';
  const prefix = migration ? 'PG_MIGRATION' : 'PG_APP';
  const pool = new pg.Pool({
    // The game holds one extra session for its lifetime advisory lock.
    max: positiveIntegerEnv(`${prefix}_POOL_MAX`, migration ? 1 : 2) + (mode === 'game' ? 1 : 0),
    connectionTimeoutMillis: positiveIntegerEnv(`${prefix}_CONNECT_TIMEOUT_MS`, migration ? 10_000 : 2_000),
    statement_timeout: positiveIntegerEnv(`${prefix}_STATEMENT_TIMEOUT_MS`, migration ? 120_000 : 3_000),
    query_timeout: positiveIntegerEnv(`${prefix}_QUERY_TIMEOUT_MS`, migration ? 130_000 : 4_000),
  });
  pool.on('error', (error) => console.error(`[postgres] Ошибка свободного подключения (${databaseErrorCode(error)}).`));
  return pool;
}

export function databaseErrorCode(error: unknown) {
  if (error instanceof Error && error.cause instanceof Error) return databaseErrorCode(error.cause);
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === 'string' && /^[A-Z0-9_]{2,30}$/.test(code)) return code;
  const message = (error as Error | undefined)?.message;
  if (message === 'Query read timeout') return 'QUERY_TIMEOUT';
  if (message === 'timeout exceeded when trying to connect' || message === 'Connection terminated due to connection timeout') {
    return 'CONNECT_TIMEOUT';
  }
  if (message === 'Connection terminated unexpectedly') return 'CONNECTION_LOST';
  return 'UNKNOWN';
}

export function schemaErrorDescription(error: unknown) {
  return error instanceof SchemaError ? error.message : `Код PostgreSQL: ${databaseErrorCode(error)}.`;
}

export async function withDatabaseMaintenance<T>(action: (client: pg.PoolClient) => Promise<T>) {
  const pool = createPool('migration');
  try {
    const client = await pool.connect();
    let unlocked = false;
    try {
      await client.query('SELECT pg_advisory_lock(19061928)');
      const result = await action(client);
      await client.query('SELECT pg_advisory_unlock(19061928)');
      unlocked = true;
      return result;
    } finally {
      // Closing the session on failure also releases the lock and any open transaction.
      client.release(!unlocked);
    }
  } finally {
    await pool.end();
  }
}
