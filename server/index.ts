import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { ServerMetrics } from './load/server-metrics';
import type { MetricCommand, MetricReply } from './load/server-metrics';
import { matchMaker, Server } from '@colyseus/core';
import { WebSocketTransport } from '@colyseus/ws-transport';
import * as rapier from '@dimforge/rapier2d-compat';
import createClipper from 'clipper2-wasm/dist/es/clipper2z.js';
import { TerrainPolygons } from '../src/terrain-polygons';
import { duelRoom, lanPort, privateDuelRoom } from '../src/network/protocol';
import { DuelRoom } from './duel-room';
import { CheckpointStore } from './db/checkpoints';
import { assertSchema, createPool, schemaErrorDescription } from './db/database';
import { maps } from '../src/maps';
import { loadMapSources } from './map-sources';
import { maxAuthRouter } from './api/max-auth';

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
const checkpoints = new CheckpointStore(pool);
const http = createServer();
const metrics = process.env.WORMIX_LOAD_METRICS === '1' && process.send ? new ServerMetrics(http) : undefined;
const corsHeaders = matchMaker.controller.DEFAULT_CORS_HEADERS;
corsHeaders['Access-Control-Allow-Headers'] += ', ngrok-skip-browser-warning';
const server = new Server({
  transport: new WebSocketTransport({ server: http, maxPayload: 4096, pingInterval: 2000, pingMaxRetries: 2 }),
});
server.router = maxAuthRouter(pool, process.env.MAX_BOT_TOKEN);
server.onBeforeShutdown(() => { checkpoints.stopAccepting(); });
server.onShutdown(() => checkpoints.shutdown());
const roomOptions = { arenas, polygons: new TerrainPolygons(clipper), metrics, checkpoints };
server.define(duelRoom, DuelRoom, roomOptions);
server.define(privateDuelRoom, DuelRoom, roomOptions);
try {
  await server.listen(metrics ? 0 : lanPort, metrics ? '127.0.0.1' : '0.0.0.0');
  // Run before the Colyseus router, which expects a single URL scheme.
  http.prependListener('request', (request) => {
    const forwarded = request.headers['x-forwarded-proto'];
    if (forwarded === undefined) return;
    const value = Array.isArray(forwarded) ? forwarded[0] ?? '' : forwarded;
    const protocol = value.split(',', 1)[0].trim().toLowerCase();
    if (protocol === 'https' || protocol === 'http') {
      request.headers['x-forwarded-proto'] = protocol;
    } else {
      delete request.headers['x-forwarded-proto'];
    }
  });
} catch (error) {
  await checkpoints.shutdown();
  throw error;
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
