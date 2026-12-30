import { once } from 'node:events';
import { createServer, type IncomingMessage } from 'node:http';
import { createRouter, Server } from '@colyseus/core';
import { WebSocketTransport } from '@colyseus/ws-transport';
import * as rapier from '@dimforge/rapier2d-compat';
import createClipper from 'clipper2-wasm/dist/es/clipper2z.js';
import { TerrainPolygons } from '../src/terrain-polygons';
import {
  creatorRoom, drainBattleWrites, interruptFailedSaves, interruptUnfinishedDuels, reconcileFailedDuelStarts,
} from './creator-duel';
import { CreatorRoom } from './duel-room';
import { createPool, schemaErrorDescription } from './db/database';
import { checkoutDuelClient } from './db/duel-storage';
import { loadMapSources } from './map-sources';
import { createGameControl } from './game-control';
import { gameControlSecret, servicePort } from './service-config';

const pool = createPool('game');
let releaseLock: (() => void) | undefined;
let control: ReturnType<typeof createGameControl> | undefined;
let game: Server | undefined;
let retries: NodeJS.Timeout | undefined;

async function close() {
  clearInterval(retries);
  try {
    try {
      await control?.close();
    } finally {
      if (game) {
        await game.gracefullyShutdown(false);
        await drainBattleWrites(pool);
      }
    }
  } finally {
    releaseLock?.();
    await pool.end();
  }
}

try {
  const port = servicePort('GAME_PORT', 2567);
  const controlPort = servicePort('GAME_INTERNAL_PORT', 2568);
  const secret = gameControlSecret();

  // Acquire the session lock before altering any unfinished battles.
  const { db, release } = await checkoutDuelClient(pool);
  releaseLock = () => release(true);
  db.once('error', () => {
    console.error('Утрачена блокировка игрового процесса в PostgreSQL.');
    process.exit(1);
  });
  const { rows: [{ locked }] } = await db.query<{ locked: boolean }>(
    'SELECT pg_try_advisory_lock(19061928, 1) AS locked',
  );
  if (!locked) throw Error('На этой базе уже запущен игровой процесс.');

  const [sources, clipper] = await Promise.all([loadMapSources(), createClipper(), rapier.init()]);
  try {
    await interruptUnfinishedDuels(pool);
  } catch (error) {
    throw Error(`Не удалось завершить прерванные дуэли. ${schemaErrorDescription(error)}`);
  }

  const http = createServer();
  game = new Server({
    gracefullyShutdown: false,
    transport: new WebSocketTransport({ server: http, maxPayload: 4096, pingInterval: 2000, pingMaxRetries: 2 }),
  });
  // The browser consumes an API-issued seat directly over WebSocket.
  game.router = createRouter({}, {
    onRequest: request => request.method === 'POST' ? new Response(null, { status: 404 }) : undefined,
  });
  game.define(creatorRoom, CreatorRoom, { sources, polygons: new TerrainPolygons(clipper), pool });
  await Promise.all([once(http, 'listening'), game.listen(port, '0.0.0.0')]);
  http.prependListener('request', normalizeForwardedProtocol);

  control = createGameControl(pool, secret);
  await control.listen({ port: controlPort, host: process.env.GAME_INTERNAL_HOST || '127.0.0.1' });
  retries = setInterval(() => {
    void interruptFailedSaves(pool);
    void reconcileFailedDuelStarts(pool);
  }, 30_000).unref();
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
