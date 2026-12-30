import { createApi } from './index';
import { createPool } from '../db/database';
import { createDrizzleClient } from '../db/drizzle-client';
import { servicePort } from '../service-config';
import { createGameClient } from './game-client';

const pool = createPool();
const api = await (async () => {
  try {
    return await createApi(pool, createDrizzleClient(pool), createGameClient());
  } catch (error) {
    await pool.end();
    throw error;
  }
})();

async function close() {
  try {
    await api.close();
  } finally {
    await pool.end();
  }
}

try {
  const address = await api.listen({ port: servicePort('API_PORT', 3000), host: '0.0.0.0' });
  console.info(`Fastify API: ${address}`);
} catch (error) {
  await close();
  throw error;
}

let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  void close().catch(() => {
    console.error('Ошибка остановки Fastify API.');
    process.exitCode = 1;
  });
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
