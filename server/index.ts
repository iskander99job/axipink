import { createServer, type IncomingMessage } from 'node:http';
import { Server } from '@colyseus/core';
import { WebSocketTransport } from '@colyseus/ws-transport';
import * as rapier from '@dimforge/rapier2d-compat';
import createClipper from 'clipper2-wasm/dist/es/clipper2z.js';
import { TerrainPolygons } from '../src/terrain-polygons';
import { creatorRoom, interruptUnfinishedDuels } from './creator-duel';
import { CreatorRoom } from './duel-room';
import { createPool, schemaErrorDescription } from './db/database';
import { createDrizzleClient } from './db/drizzle-client';
import { checkMigrationHistory } from './db/migration-history';
import { assertStarterCatalogs } from './db/starter-catalogs';
import { loadMapSources } from './map-sources';
import { createApi } from './api/index';

const pool = createPool();
const db = createDrizzleClient(pool);
try {
  await checkMigrationHistory(pool);
  await assertStarterCatalogs(db);
} catch (error) {
  await pool.end();
  throw Error(`Не удалось проверить готовность PostgreSQL. ${schemaErrorDescription(error)}`);
}
try {
  await interruptUnfinishedDuels(pool);
} catch (error) {
  await pool.end();
  throw Error(`Не удалось завершить прерванные дуэли. ${schemaErrorDescription(error)}`);
}
const [sources, clipper] = await Promise.all([
  loadMapSources(),
  createClipper(),
  rapier.init(),
]).catch(async (error: unknown) => {
  await pool.end();
  throw error;
});
const api = await createApi(pool, db).catch(async (error: unknown) => {
  await pool.end();
  throw error;
});
const http = createServer();
const server = new Server({
  transport: new WebSocketTransport({ server: http, maxPayload: 4096, pingInterval: 2000, pingMaxRetries: 2 }),
});
server.onShutdown(async () => {
  try {
    await api.close();
  } finally {
    await pool.end();
  }
});
server.define(creatorRoom, CreatorRoom, { sources, polygons: new TerrainPolygons(clipper), pool });
try {
  await server.listen(2567, '0.0.0.0');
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
  await pool.end();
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
