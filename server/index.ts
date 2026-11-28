import { readFile } from 'node:fs/promises';
import { Server } from '@colyseus/core';
import { WebSocketTransport } from '@colyseus/ws-transport';
import * as rapier from '@dimforge/rapier2d-compat';
import createClipper from 'clipper2-wasm/dist/es/clipper2z.js';
import { TerrainPolygons } from '../src/terrain-polygons';
import type { SolidSource } from '../src/terrain-state';
import { duelRoom, lanPort } from '../src/network/protocol';
import { DuelRoom } from './duel-room';

const [json, clipper] = await Promise.all([
  readFile(new URL('../src/generated/terrain-solid.json', import.meta.url), 'utf8'),
  createClipper(),
  rapier.init(),
]);
const source: SolidSource = JSON.parse(json);
const server = new Server({
  transport: new WebSocketTransport({ maxPayload: 4096, pingInterval: 2000, pingMaxRetries: 2 }),
});
server.define(duelRoom, DuelRoom, { source, polygons: new TerrainPolygons(clipper) });
await server.listen(lanPort, '0.0.0.0');
