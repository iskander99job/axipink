import type { IncomingMessage, RequestListener } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify from 'fastify';
import { CloseCode, createRouter, matchMaker, Server } from '@colyseus/core';
import { RedisDriver } from '@colyseus/redis-driver';
import { RedisPresence } from '@colyseus/redis-presence';
import { WebSocketTransport } from '@colyseus/ws-transport';
import * as rapier from '@dimforge/rapier2d-compat';
import createClipper from 'clipper2-wasm/dist/es/clipper2z.js';
import { TerrainPolygons } from '../shared/game/terrain/terrain-polygons';
import { creatorRoom, startRoomMaintenance } from './creator-duel';
import { CreatorRoom } from './duel-room';
import { loadMapSources } from './map-sources';
import { registerGameControl } from './game-control';
import { createDuelDataClient } from './duel-data-client';
import { registerInternalRoutes } from '../shared/backend/internal-http';
import { loadServiceConfig } from '../shared/backend/service-config';

const config = loadServiceConfig();
// The SDK adds the scheme, processId and roomId to the seat's publicAddress.
const publicAddress = process.env.COLYSEUS_PUBLIC_ADDRESS;
if (publicAddress !== undefined) {
  const url = URL.parse(`https://${publicAddress}`);
  if (!url || url.username || url.password || url.search || url.hash ||
      !/^\/game\/[1-9]\d*$/.test(url.pathname) || publicAddress !== url.host + url.pathname) {
    throw Error('COLYSEUS_PUBLIC_ADDRESS должен иметь вид game.example.com/game/1.');
  }
}
const redisUrl = URL.parse(process.env.REDIS_URL ?? '');
if (!redisUrl?.hostname || !['redis:', 'rediss:'].includes(redisUrl.protocol) ||
    redisUrl.port === '0' || (redisUrl.pathname && !/^\/\d*$/.test(redisUrl.pathname)) || redisUrl.hash) {
  throw Error('Укажите REDIS_URL в формате redis://host:port или rediss://host:port.');
}
const app = Fastify({ logger: false, bodyLimit: 4096, requestTimeout: 5000, connectionTimeout: 20_000 });
let game: Server | undefined;
let ready = false;
let stopMaintenance: (() => void) | undefined;
const drainTimeoutMs = 10 * 60_000;

async function close() {
  // Colyseus excludes the process from matchmaking, locks its rooms and
  // waits for them to dispose. Keep internal HTTP available for active duels.
  const deadline = setTimeout(() => {
    console.warn('Истекло время завершения дуэлей. Закрываем оставшиеся комнаты.');
    void Promise.all(matchMaker.disconnectAll(CloseCode.SERVER_SHUTDOWN)).catch(() => {
      console.error('Ошибка закрытия оставшихся комнат.');
    });
  }, drainTimeoutMs).unref();
  // Leave time after the deadline for the final 5s API call and transport teardown.
  const watchdog = setTimeout(() => {
    console.error('Истекло время остановки Colyseus.');
    process.exit(1);
  }, drainTimeoutMs + 15_000).unref();
  let completed = false;
  game?.onShutdown(() => { completed = true; });
  try {
    await game?.gracefullyShutdown(false);
    // Server.gracefullyShutdown catches Redis errors internally. If that happened
    // before drain completed, keep serving live rooms until the same deadline.
    if (ready && !completed) {
      console.error('Colyseus не завершил штатную остановку.');
      while (matchMaker.stats.local.roomCount > 0) await delay(500);
      process.exit(1);
    }
  } finally {
    clearTimeout(deadline);
    stopMaintenance?.();
    ready = false;
    await app.close();
    clearTimeout(watchdog);
  }
}

try {
  const data = createDuelDataClient(config.api.url, config.internalApiKey);
  registerInternalRoutes(app, config.internalApiKey, scope => registerGameControl(scope, () => ready));
  const [sources, clipper] = await Promise.all([loadMapSources(), createClipper(), rapier.init()]);
  const http = app.server;
  const transport = new WebSocketTransport({
    noServer: true, maxPayload: 4096, pingInterval: 2000, pingMaxRetries: 2,
  }).attachToServer(http);
  game = new Server({
    gracefullyShutdown: false,
    publicAddress,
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

  await app.listen({ port: config.game.port, host: config.host, exclusive: true });
  stopMaintenance = startRoomMaintenance();
  ready = true;
  process.send?.('ready');
  console.info(`Colyseus: порт ${config.game.port}`);
} catch (error) {
  await close();
  throw error;
}

let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  console.info('Остановка Colyseus. Ждём завершения активных боёв до 10 минут.');
  void close().catch(() => {
    console.error('Ошибка остановки Colyseus.');
    process.exitCode = 1;
  });
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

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
