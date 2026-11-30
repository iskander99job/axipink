import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { ServerMetrics } from './load/server-metrics';
import type { MetricCommand, MetricReply } from './load/server-metrics';
import { readFile } from 'node:fs/promises';
import { Server, matchMaker } from '@colyseus/core';
import { Redis } from 'ioredis';
import { LanDiagnostics } from './lan-diagnostics';
import { RedisDriver } from '@colyseus/redis-driver';
import { RedisPresence } from '@colyseus/redis-presence';
import { WebSocketTransport } from '@colyseus/ws-transport';
import * as rapier from '@dimforge/rapier2d-compat';
import createClipper from 'clipper2-wasm/dist/es/clipper2z.js';
import { TerrainPolygons } from '../src/terrain-polygons';
import type { SolidSource } from '../src/terrain-state';
import { duelRoom, inviteParam, inviteRoom, lanPort, recoveryKeyParam } from '../src/network/protocol';
import { BattleStore } from './battle-store';
import { DuelRoom } from './duel-room';
import type { BattleRecovery } from './duel-room';

const [json, clipper] = await Promise.all([
  readFile(new URL('../src/generated/terrain-solid.json', import.meta.url), 'utf8'),
  createClipper(),
  rapier.init(),
]);
const source: SolidSource = JSON.parse(json);
const http = createServer();
const metrics = process.env.WORMIX_LOAD_METRICS === '1' && process.send ? new ServerMetrics(http) : undefined;
const databaseUrl = metrics ? undefined : process.env.DATABASE_URL;
const redisUrl = metrics ? undefined : process.env.REDIS_URL;
const publicAddress = metrics ? undefined : process.env.WORMIX_PUBLIC_ADDRESS;
const port = metrics ? 0 : Number(process.env.WORMIX_PORT ?? lanPort);
const restoreId = metrics ? undefined : process.env.WORMIX_RESTORE_BATTLE_ID;
const restoreUrl = process.env.WORMIX_RESTORE_CLIENT_URL;
if (!metrics && (!Number.isInteger(port) || port < 1 || port > 65535)) throw Error('Некорректный WORMIX_PORT.');
if (redisUrl && !publicAddress) throw Error('Для Redis задайте WORMIX_PUBLIC_ADDRESS для этого процесса.');
if (restoreId && (!databaseUrl || !restoreUrl)) {
  throw Error('Для восстановления задайте DATABASE_URL и WORMIX_RESTORE_CLIENT_URL.');
}

const store = databaseUrl ? new BattleStore(databaseUrl) : undefined;
try {
  await store?.migrate();
} catch (error) {
  await store?.close();
  throw error;
}

const diagnosticsEnabled = !metrics && process.env.WORMIX_LAN_DIAG === '1';
const diagnosticRedis = diagnosticsEnabled && redisUrl ? new Redis(redisUrl) : undefined;
const diagnostics = diagnosticsEnabled ? new LanDiagnostics(port, diagnosticRedis) : undefined;
const server = new Server({
  publicAddress,
  presence: redisUrl ? new RedisPresence(redisUrl) : undefined,
  driver: redisUrl ? new RedisDriver(diagnosticRedis ?? redisUrl) : undefined,
  transport: new WebSocketTransport({ server: http, maxPayload: 4096, pingInterval: 2000, pingMaxRetries: 2 }),
});
const recoveries = new Map<string, BattleRecovery>();
const roomOptions = {
  source, polygons: new TerrainPolygons(clipper), metrics, store, diagnostics,
  takeRecovery(ticket: unknown) {
    if (typeof ticket !== 'string') return;
    const recovery = recoveries.get(ticket);
    recoveries.delete(ticket);
    return recovery;
  },
};
server.define(duelRoom, DuelRoom, { ...roomOptions, privateInvite: false });
server.define(inviteRoom, DuelRoom, { ...roomOptions, privateInvite: true });
if (diagnostics) server.onBeforeShutdown(() => diagnostics.close());
if (store) server.onShutdown(() => store.close());
try {
  await server.listen(port, metrics ? '127.0.0.1' : '0.0.0.0');
  if (restoreId && restoreUrl && store) {
    const clientUrl = new URL(restoreUrl);
    const keys: BattleRecovery['keys'] = [randomBytes(32).toString('base64url'), randomBytes(32).toString('base64url')];
    const ticket = randomBytes(32).toString('base64url');
    const roomId = await store.recover(restoreId, async (state, previousRoomId) => {
      if ((await matchMaker.findRoomsByIds([previousRoomId])).has(previousRoomId)) {
        throw Error('Комната боя ещё существует. Сначала дождитесь её удаления.');
      }
      recoveries.set(ticket, { state, keys });
      try {
        const room = await matchMaker.handleCreateRoom(inviteRoom, { recoveryTicket: ticket });
        if (!room.roomId) throw Error('Не удалось создать комнату восстановления.');
        return room.roomId;
      } finally {
        recoveries.delete(ticket);
      }
    });
    clientUrl.searchParams.set(inviteParam, roomId);
    for (const [slot, key] of keys.entries()) {
      clientUrl.hash = new URLSearchParams({ [recoveryKeyParam]: key }).toString();
      console.log(`Ссылка восстановления для игрока ${slot + 1}: ${clientUrl.href}`);
    }
  }
} catch (error) {
  await server.gracefullyShutdown(false);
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
