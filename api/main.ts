import { createApi } from './index';
import { createPool } from './db/database';
import { createDrizzleClient } from './db/drizzle-client';
import { loadServiceConfig } from '../shared/backend/service-config';
import { createGameClient } from './game-client';

const config = loadServiceConfig();
const pool = createPool();
let api: Awaited<ReturnType<typeof createApi>> | undefined;

async function close() {
  try {
    await api?.close();
  } finally {
    await pool.end();
  }
}

try {
  const game = createGameClient(config.game.url, config.internalApiKey);
  api = await createApi(pool, createDrizzleClient(pool), game, config.internalApiKey);
  const address = await api.listen({ port: config.api.port, host: config.host });
  process.send?.('ready');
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
