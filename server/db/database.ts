import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { loadEnvFile } from 'node:process';
import pg from 'pg';

const migrationsDir = new URL('./migrations/', import.meta.url);
// The published rewrite of 002 already created ranks and omitted players.level.
const rewrittenPlayersChecksum = '3d0ed75da2a6ddcadaa1035e01170a778b9d50265a638ae9835f7847b6c86d9b';

class SchemaError extends Error {}

function positiveIntegerEnv(name: string, fallback: number) {
  const value = process.env[name];
  if (value === undefined) return fallback;

  const number = Number(value);
  // PostgreSQL statement_timeout and Node.js timers use signed 32-bit milliseconds.
  if (!/^\d+$/.test(value) || !Number.isInteger(number) || number < 1 || number > 2_147_483_647) {
    throw new Error(`${name} должен быть целым числом от 1 до 2147483647.`);
  }
  return number;
}

export function createPool(mode: 'app' | 'migration' = 'app') {
  try {
    loadEnvFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const migration = mode === 'migration';
  const prefix = migration ? 'PG_MIGRATION' : 'PG_APP';
  const pool = new pg.Pool({
    max: positiveIntegerEnv(`${prefix}_POOL_MAX`, migration ? 1 : 2),
    connectionTimeoutMillis: positiveIntegerEnv(`${prefix}_CONNECT_TIMEOUT_MS`, migration ? 10_000 : 2_000),
    statement_timeout: positiveIntegerEnv(`${prefix}_STATEMENT_TIMEOUT_MS`, migration ? 120_000 : 3_000),
    query_timeout: positiveIntegerEnv(`${prefix}_QUERY_TIMEOUT_MS`, migration ? 130_000 : 4_000),
  });
  pool.on('error', (error) => console.error(`[postgres] Ошибка свободного подключения (${databaseErrorCode(error)}).`));
  return pool;
}

export function databaseErrorCode(error: unknown) {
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

async function migrations() {
  const names = (await readdir(migrationsDir)).filter((name) => /^\d{3}_[a-z0-9_]+\.sql$/.test(name)).sort();
  if (!names.length) throw new SchemaError('SQL-миграции не найдены.');
  return Promise.all(names.map(async (name) => {
    const sql = (await readFile(new URL(name, migrationsDir), 'utf8')).replace(/\r\n/g, '\n');
    return { name, sql, checksum: createHash('sha256').update(sql).digest('hex') };
  }));
}

async function applied(client: pg.Pool | pg.PoolClient) {
  const { rows } = await client.query<{ name: string; checksum: string }>(
    'SELECT name, checksum FROM schema_migrations ORDER BY name');
  return rows;
}

function verifyPrefix(files: Awaited<ReturnType<typeof migrations>>, rows: Awaited<ReturnType<typeof applied>>) {
  if (rows.some(({ name, checksum }, i) => {
    const file = files[i];
    if (file?.name !== name) return true;
    if (name === '002_players.sql' && checksum === rewrittenPlayersChecksum) return false;
    return file.checksum !== checksum;
  })) {
    throw new SchemaError('Список или контрольные суммы применённых миграций не совпадают с репозиторием.');
  }
}

export async function assertSchema(pool: pg.Pool) {
  const files = await migrations();
  const rows = await applied(pool);
  verifyPrefix(files, rows);
  if (rows.length !== files.length) throw new SchemaError('Есть неприменённые миграции.');
  await pool.query(`SELECT battle_id, match_type, status, created_at, updated_at, finished_at, turn_number,
    active_player, winner, finish_reason, state_version, checkpoint_revision, state FROM network_battles LIMIT 0`);
  await pool.query('SELECT battle_id, slot, participant_id FROM network_battle_participants LIMIT 0');
}

export async function migrate(pool: pg.Pool) {
  const files = await migrations();
  const client = await pool.connect();
  let succeeded = false;
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(19061928)');
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const rows = await applied(client);
    verifyPrefix(files, rows);
    for (const { name, checksum, sql } of files.slice(rows.length)) {
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)', [name, checksum]);
    }
    await client.query('COMMIT');
    succeeded = true;
  } finally {
    // Destroy the connection on error so PostgreSQL rolls back any open transaction.
    client.release(!succeeded);
  }
}
