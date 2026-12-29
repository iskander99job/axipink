import { drizzle } from 'drizzle-orm/node-postgres';
import type { Pool, PoolClient } from 'pg';
import * as schema from './schema';

export function createDrizzleClient(client: Pool | PoolClient) {
  return drizzle(client, { schema });
}

export type Database = ReturnType<typeof createDrizzleClient>;

export async function playerTransaction<T>(pool: Pool, action: (db: Database) => Promise<T>) {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const result = await action(createDrizzleClient(client));
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}
