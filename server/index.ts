import { randomBytes, randomUUID } from 'node:crypto';
import { loadEnvFile } from 'node:process';
import { once } from 'node:events';
import { createServer, type IncomingMessage } from 'node:http';
import { createRouter, Server } from '@colyseus/core';
import { WebSocketTransport } from '@colyseus/ws-transport';
import * as rapier from '@dimforge/rapier2d-compat';
import createClipper from 'clipper2-wasm/dist/es/clipper2z.js';
import { TerrainPolygons } from '../shared/game/terrain/terrain-polygons';
import { creatorRoom } from './creator-duel';
import { CreatorRoom } from './duel-room';
import { loadMapSources } from './map-sources';
import { createGameControl } from './game-control';
import { createDuelDataClient } from './duel-data-client';
import { gameControlSecret, servicePort } from '../shared/backend/service-config';

const envFile = process.env.GAME_ENV_FILE || '.env.game';
try {
  loadEnvFile(envFile);
} catch (error) {
  if (process.env.GAME_ENV_FILE || (error as NodeJS.ErrnoException).code !== 'ENOENT') {
    throw Error('Не удалось загрузить файл настроек Colyseus.');
  }
}

const identity = { instanceId: randomUUID(), proof: randomBytes(32).toString('hex') };
let control: ReturnType<typeof createGameControl> | undefined;
let game: Server | undefined;
let ready = false;

async function close() {
  ready = false;
  try {
    await game?.gracefullyShutdown(false);
  } finally {
    await control?.close();
  }
}

try {
  const port = servicePort('GAME_PORT', 2567);
  const controlPort = servicePort('GAME_INTERNAL_PORT', 2568);
  const secret = gameControlSecret();
  const data = createDuelDataClient(secret, identity);
  // Keep the exclusive listener through shutdown and advertise readiness only
  // after the game transport and its in-memory room registry are available.
  control = createGameControl(secret, identity, () => ready);
  await control.listen({ port: controlPort, host: process.env.GAME_INTERNAL_HOST || '127.0.0.1', exclusive: true });

  const [sources, clipper] = await Promise.all([loadMapSources(), createClipper(), rapier.init()]);
  const http = createServer();
  game = new Server({
    gracefullyShutdown: false,
    transport: new WebSocketTransport({ server: http, maxPayload: 4096, pingInterval: 2000, pingMaxRetries: 2 }),
  });
  // The browser consumes an API-issued seat directly over WebSocket.
  game.router = createRouter({}, {
    onRequest: request => request.method === 'POST' ? new Response(null, { status: 404 }) : undefined,
  });
  game.define(creatorRoom, CreatorRoom, { sources, polygons: new TerrainPolygons(clipper), data });
  await Promise.all([once(http, 'listening'), game.listen(port, '0.0.0.0')]);
  http.prependListener('request', normalizeForwardedProtocol);

  ready = true;
  console.info(`Colyseus: порт ${port}`);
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
