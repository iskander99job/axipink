import { createServer } from 'node:http';
import { ServerMetrics } from './load/server-metrics';
import type { MetricCommand, MetricReply } from './load/server-metrics';
import { readFile } from 'node:fs/promises';
import { Server } from '@colyseus/core';
import { WebSocketTransport } from '@colyseus/ws-transport';
import * as rapier from '@dimforge/rapier2d-compat';
import createClipper from 'clipper2-wasm/dist/es/clipper2z.js';
import { TerrainPolygons } from '../src/terrain-polygons';
import type { SolidSource } from '../src/terrain-state';
import { duelRoom, inviteRoom, lanPort } from '../src/network/protocol';
import { DuelRoom } from './duel-room';

const [json, clipper] = await Promise.all([
  readFile(new URL('../src/generated/terrain-solid.json', import.meta.url), 'utf8'),
  createClipper(),
  rapier.init(),
]);
const source: SolidSource = JSON.parse(json);
const http = createServer();
const metrics = process.env.WORMIX_LOAD_METRICS === '1' && process.send ? new ServerMetrics(http) : undefined;
const server = new Server({
  transport: new WebSocketTransport({ server: http, maxPayload: 4096, pingInterval: 2000, pingMaxRetries: 2 }),
});
const roomOptions = { source, polygons: new TerrainPolygons(clipper), metrics };
server.define(duelRoom, DuelRoom, { ...roomOptions, privateInvite: false });
server.define(inviteRoom, DuelRoom, { ...roomOptions, privateInvite: true });
await server.listen(metrics ? 0 : lanPort, metrics ? '127.0.0.1' : '0.0.0.0');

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
