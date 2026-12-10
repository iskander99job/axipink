import { createServer, type IncomingMessage } from 'node:http';
import { createHash } from 'node:crypto';
import { ServerMetrics } from './load/server-metrics';
import type { MetricCommand, MetricReply } from './load/server-metrics';
import { Server } from '@colyseus/core';
import { WebSocketTransport } from '@colyseus/ws-transport';
import * as rapier from '@dimforge/rapier2d-compat';
import createClipper from 'clipper2-wasm/dist/es/clipper2z.js';
import { TerrainPolygons } from '../src/terrain-polygons';
import { duelRoom, lanPort, privateDuelRoom } from '../src/network/protocol';
import { creatorRoom, markDuelsForRestart, restoreRestartedDuels } from './creator-duel';
import { CreatorRoom, DuelRoom } from './duel-room';
import { CheckpointStore } from './db/checkpoints';
import { assertSchema, createPool, schemaErrorDescription } from './db/database';
import { maps } from '../src/maps';
import { loadMapSources } from './map-sources';
import { createApi } from './api/index';

const [sources, clipper] = await Promise.all([
  loadMapSources(),
  createClipper(),
  rapier.init(),
]);
const arenas = new Map(Array.from(sources, ([id, source]) => [id, {
  source, version: createHash('sha256').update(JSON.stringify([maps[id], source])).digest('hex'),
}]));
const pool = createPool();
try {
  await assertSchema(pool);
} catch (error) {
  await pool.end();
  throw Error(`PostgreSQL недоступен или схема не актуальна. ${schemaErrorDescription(error)} Проверьте подключение и выполните npm run db:migrate.`);
}
const api = await createApi(pool).catch(async (error: unknown) => {
  await pool.end();
  throw error;
});
const checkpoints = new CheckpointStore(pool);
const http = createServer();
const metrics = process.env.WORMIX_LOAD_METRICS === '1' && process.send ? new ServerMetrics(http) : undefined;
const server = new Server({
  transport: new WebSocketTransport({ server: http, maxPayload: 4096, pingInterval: 2000, pingMaxRetries: 2 }),
});
server.onBeforeShutdown(async () => {
  checkpoints.stopAccepting();
  await markDuelsForRestart(pool);
});
server.onShutdown(async () => {
  await api.close();
  await checkpoints.shutdown();
});
const roomOptions = { arenas, polygons: new TerrainPolygons(clipper), metrics, checkpoints };
server.define(duelRoom, DuelRoom, roomOptions);
server.define(privateDuelRoom, DuelRoom, roomOptions);
server.define(creatorRoom, CreatorRoom, { ...roomOptions, pool });
try {
  await server.listen(metrics ? 0 : lanPort, metrics ? '127.0.0.1' : '0.0.0.0');
  await restoreRestartedDuels(pool);
  // Dispatch each HTTP request once. WebSocket upgrades stay with Colyseus.
  const gameHandlers = http.listeners('request');
  http.removeAllListeners('request');
  http.on('request', (request, response) => {
    if (request.url?.startsWith('/api/')) {
      api.routing(request, response);
      return;
    }
    // The Colyseus router expects a single URL scheme.
    normalizeForwardedProtocol(request);
    for (const handler of gameHandlers) handler.call(http, request, response);
  });
} catch (error) {
  await api.close();
  await checkpoints.shutdown();
  throw error;
}

function normalizeForwardedProtocol(request: IncomingMessage) {
  const forwarded = request.headers['x-forwarded-proto'];
  if (forwarded === undefined) return;
  const value = Array.isArray(forwarded) ? forwarded[0] ?? '' : forwarded;
  const protocol = value.split(',', 1)[0].trim().toLowerCase();
  if (protocol === 'https' || protocol === 'http') {
    request.headers['x-forwarded-proto'] = protocol;
  } else {
    delete request.headers['x-forwarded-proto'];
  }
}

if (metrics) {
  process.on('message', async ({ id, command }: { id: number; command: MetricCommand }) => {
    if (command === 'shutdown') {
      await server.gracefullyShutdown(false);
      process.disconnect?.();
      return;
    }
    if (command === 'reset') metrics.reset();
    if (command === 'sample') metrics.observe();
    process.send?.({ id, report: metrics.report() } satisfies MetricReply);
  });
  const address = http.address();
  if (!address || typeof address === 'string') throw Error('Не удалось определить порт сервера.');
  process.send?.({ port: address.port } satisfies MetricReply);
}
