import { randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage, RequestListener } from 'node:http';
import Fastify from 'fastify';
import { createRouter, Server } from '@colyseus/core';
import { RedisDriver } from '@colyseus/redis-driver';
import { RedisPresence } from '@colyseus/redis-presence';
import { WebSocketTransport } from '@colyseus/ws-transport';
import * as rapier from '@dimforge/rapier2d-compat';
import createClipper from 'clipper2-wasm/dist/es/clipper2z.js';
import { TerrainPolygons } from '../shared/game/terrain/terrain-polygons';
import { creatorRoom } from './creator-duel';
import { CreatorRoom } from './duel-room';
import { loadMapSources } from './map-sources';
import { registerGameControl } from './game-control';
import { createDuelDataClient } from './duel-data-client';
import { registerInternalRoutes } from '../shared/backend/internal-http';
import { loadServiceConfig } from '../shared/backend/service-config';

const config = loadServiceConfig();
const redisUrl = URL.parse(process.env.REDIS_URL ?? '');
if (!redisUrl?.hostname || !['redis:', 'rediss:'].includes(redisUrl.protocol) ||
    redisUrl.port === '0' || (redisUrl.pathname && !/^\/\d*$/.test(redisUrl.pathname)) || redisUrl.hash) {
  throw Error('Укажите REDIS_URL в формате redis://host:port или rediss://host:port.');
}
const identity = { instanceId: randomUUID(), proof: randomBytes(32).toString('hex') };
const app = Fastify({ logger: false, bodyLimit: 4096, requestTimeout: 5000, connectionTimeout: 20_000 });
let game: Server | undefined;
let ready = false;

async function close() {
  ready = false;
  try {
    await game?.gracefullyShutdown(false);
  } finally {
    await app.close();
  }
}

try {
  const data = createDuelDataClient(config.api.url, config.internalApiKey, identity);
  registerInternalRoutes(app, config.internalApiKey, scope => registerGameControl(scope, identity, () => ready));
  const [sources, clipper] = await Promise.all([loadMapSources(), createClipper(), rapier.init()]);
  const http = app.server;
  const transport = new WebSocketTransport({
    noServer: true, maxPayload: 4096, pingInterval: 2000, pingMaxRetries: 2,
  }).attachToServer(http);
  game = new Server({
    gracefullyShutdown: false,
    transport,
    presence: new RedisPresence(redisUrl.href),
    driver: new RedisDriver(redisUrl.href),
  });
  // The browser consumes an API-issued seat directly over WebSocket.
  game.router = createRouter({}, {
    onRequest: request => request.method === 'POST' ? new Response(null, { status: 404 }) : undefined,
  });
  game.define(creatorRoom, CreatorRoom, { sources, polygons: new TerrainPolygons(clipper), data });

  // Prepare Colyseus without opening a second port. Keep its body reader away
  // from Fastify so internal requests are authenticated before parsing.
  http.removeListener('request', app.routing);
  await game.serverless();
  const [gameHandler] = http.listeners('request') as RequestListener[];
  http.removeListener('request', gameHandler);
  http.on('request', (request, response) => {
    if (request.url?.startsWith('/internal/')) return app.routing(request, response);
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method ?? '')) {
      response.writeHead(404).end();
      return;
    }
    normalizeForwardedProtocol(request);
    gameHandler.call(http, request, response);
  });

  await app.listen({ port: config.game.port, host: '0.0.0.0', exclusive: true });
  ready = true;
  console.info(`Colyseus: порт ${config.game.port}`);
} catch (error) {
  await close();
  throw error;
}

let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  void close().catch(() => {
    console.error('Ошибка остановки Colyseus.');
    process.exitCode = 1;
  });
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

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
