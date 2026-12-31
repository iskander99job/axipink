import { createApi } from './index';
import { createPool } from './db/database';
import { createDrizzleClient } from './db/drizzle-client';
import { internalApiKey, loadEnvironment, servicePort } from '../shared/backend/service-config';
import { createGameClient } from './game-client';
import { createDuelControl } from './duel-control';

loadEnvironment();
const pool = createPool();
let api: Awaited<ReturnType<typeof createApi>> | undefined;
let control: ReturnType<typeof createDuelControl> | undefined;

async function close() {
  try {
    try {
      await api?.close();
    } finally {
      await control?.close();
    }
  } finally {
    await pool.end();
  }
}

try {
  const game = createGameClient();
  control = createDuelControl(pool, game, internalApiKey());
  api = await createApi(pool, createDrizzleClient(pool), game);
  await control.listen({ port: servicePort('API_INTERNAL_PORT', 3001), host: process.env.API_INTERNAL_HOST || '127.0.0.1' });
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
