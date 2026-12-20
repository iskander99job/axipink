import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { loadEnvFile } from 'node:process';
import pg from 'pg';

const migrationsDir = new URL('./migrations/', import.meta.url);
// The published rewrite of 002 already created ranks and omitted players.level.
const rewrittenPlayersChecksum = '3d0ed75da2a6ddcadaa1035e01170a778b9d50265a638ae9835f7847b6c86d9b';
// The bot branch added max_hp in 004. Migration 007 also upgrades the original 004.
const ranksWithHealthChecksum = 'f27ad74e7e4edc4d9de5c9b76935a35d51cd5d36232f5d655c02792eb6d61f2e';

class SchemaError extends Error {}

export function createPool() {
  try {
    loadEnvFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const pool = new pg.Pool({
    max: 2,
    connectionTimeoutMillis: 2000,
    statement_timeout: 3000,
    query_timeout: 4000,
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
    if (name === '004_player_ranks.sql' && checksum === ranksWithHealthChecksum) return false;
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
