import { fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import createClipper from 'clipper2-wasm/dist/es/clipper2z.js';
import { TerrainPolygons } from '../../src/terrain-polygons';
import type { SolidSource } from '../../src/terrain-state';
import { snapshotIntervalMs } from '../../src/network/protocol';
import { ProcessMetrics } from './process-metrics';
import type { MetricCommand, MetricReply, ServerReport } from './server-metrics';
import { reportError, VirtualDuel } from './virtual-duel';
import type { WorkloadStats } from './virtual-duel';

const { values } = parseArgs({ options: {
  rooms: { type: 'string', default: '5' },
  seconds: { type: 'string', default: '60' },
  scenario: { type: 'string', default: 'duel' },
  out: { type: 'string', default: 'load-report.json' },
} });
const rooms = Number(values.rooms);
const seconds = Number(values.seconds);
const scenario = values.scenario;
if (![1, 5, 10, 25, 50, 100].includes(rooms) || !Number.isSafeInteger(seconds) || seconds < 1 ||
    (scenario !== 'duel' && scenario !== 'burst') || !values.out) {
  throw Error('Параметры: --rooms 1|5|10|25|50|100 --seconds <целое > 0> --scenario duel|burst --out <файл JSON>');
}

function message(child: ChildProcess, matches: (reply: MetricReply) => boolean, send?: () => void) {
  return new Promise<MetricReply>((resolve, reject) => {
    const timeout = setTimeout(() => finish(Error('Сервер не ответил по IPC.')), 15000);
    const exit = () => finish(Error('Процесс сервера завершился.'));
    const receive = (reply: MetricReply) => { if (matches(reply)) finish(undefined, reply); };
    function finish(error?: Error, reply?: MetricReply) {
      clearTimeout(timeout);
      child.off('message', receive);
      child.off('exit', exit);
      child.off('error', finish);
      if (error) reject(error);
      else resolve(reply!);
    }
    child.on('message', receive);
    child.once('exit', exit);
    child.once('error', finish);
    try { send?.(); } catch (error) { finish(error as Error); }
  });
}

const source: SolidSource = JSON.parse(await readFile(new URL('../../src/generated/terrain-solid.json', import.meta.url), 'utf8'));
const polygons = new TerrainPolygons(await createClipper());
const stats: WorkloadStats = { errors: 0, errorKinds: {}, terrainDesyncs: 0, terrainRecoveries: 0,
  snapshotDesyncs: 0, snapshotPairsCompared: 0, snapshotUnpaired: 0, snapshotDifferences: [],
  completedBattles: 0, startedBattles: 0, burstReleases: 0,
  actions: { move: 0, jump: 0, aim: 0, charge: 0, release: 0 } };
const child = fork(fileURLToPath(new URL('../index.ts', import.meta.url)), {
  execArgv: ['--import', 'tsx'],
  env: { ...process.env, WORMIX_LOAD_METRICS: '1' },
});
const generator = new ProcessMetrics();
const controller = new AbortController();
const stop = () => controller.abort();
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
let serial = 0;
async function request(command: MetricCommand): Promise<ServerReport> {
  const id = ++serial;
  const reply = await message(child, (value) => 'id' in value && value.id === id,
    () => child.send({ id, command }));
  if (!('report' in reply)) throw Error('Некорректный ответ сервера.');
  return reply.report;
}

async function close(duel: VirtualDuel) {
  await Promise.race([
    duel.close().catch(() => reportError(stats, 'disconnect')),
    sleep(2500, undefined, { ref: false }),
  ]);
}

const active = new Map<number, VirtualDuel>();
const pending = new Map<number, Promise<void>>();
const retryAt = new Map<number, number>();
let endpoint = '';
let measuring = false;

function create(slot: number) {
  const duel = new VirtualDuel(endpoint, source, polygons, stats);
  const task = (async () => {
    try {
      await duel.connect(controller.signal);
      active.set(slot, duel);
      if (measuring) duel.start();
    } catch {
      if (!controller.signal.aborted) reportError(stats, 'connect');
      retryAt.set(slot, performance.now() + 1000);
      await close(duel);
    }
  })().finally(() => pending.delete(slot));
  pending.set(slot, task);
  return task;
}

try {
  const ready = await message(child, (value) => 'port' in value);
  if (!('port' in ready)) throw Error('Сервер не сообщил порт.');
  endpoint = `http://127.0.0.1:${ready.port}`;
  await sleep(500);
  const baseline = { server: await request('report'), generator: generator.report() };

  // Matchmaking is batched before the measured window so all initial rooms can start together.
  for (let slot = 0; slot < rooms && !controller.signal.aborted; slot += 10) {
    await Promise.all(Array.from({ length: Math.min(10, rooms - slot) }, (_, i) => create(slot + i)));
  }
  controller.signal.throwIfAborted();
  await request('reset');
  generator.reset();
  measuring = true;
  const started = performance.now();
  const burstAt = scenario === 'burst' ? started + 1800 : undefined;
  for (const duel of active.values()) duel.start(burstAt);
  let nextSample = started;
  while (!controller.signal.aborted && performance.now() - started < seconds * 1000) {
    const now = performance.now();
    for (const [slot, duel] of active) {
      if (duel.finished || duel.failed) {
        if (duel.finished) stats.completedBattles++;
        else reportError(stats, 'battle.interrupted-or-stalled');
        active.delete(slot);
        pending.set(slot, close(duel).finally(() => pending.delete(slot)));
      } else {
        duel.drive(now);
      }
    }
    for (let slot = 0; slot < rooms && pending.size < 10; slot++) {
      if (!active.has(slot) && !pending.has(slot) && now >= (retryAt.get(slot) ?? 0)) void create(slot);
    }
    if (now >= nextSample) {
      await request('sample');
      nextSample = now + 1000;
    }
    await sleep(Math.max(0, snapshotIntervalMs - (performance.now() - now)));
  }

  const completed = !controller.signal.aborted;
  const load = { server: await request('sample'), generator: generator.report() };
  measuring = false;
  controller.abort();
  await Promise.allSettled([...pending.values()]);
  await Promise.all([...active.values()].map(close));
  active.clear();
  const cleanupStarted = performance.now();
  let serverAfter = await request('report');
  while (serverAfter.liveRooms && performance.now() - cleanupStarted < 15000) {
    await sleep(250);
    serverAfter = await request('report');
  }
  await sleep(2000);
  serverAfter = await request('report');
  const after = { server: serverAfter, generator: generator.report() };
  const peakRooms = Math.max(0, ...load.server.roomSamples.map(({ rooms }) => rooms));
  const report = { parameters: { rooms, seconds, scenario }, completed,
    baseline, load: { ...load, sampledPeakActiveRooms: peakRooms }, after, workload: stats, cleanup: { allRoomsDisposed: serverAfter.liveRooms === 0,
      serverRssChangeFromPeakBytes: serverAfter.process.memory.rss - load.server.process.peakRssBytes,
      serverHeapChangeFromPeakBytes: serverAfter.process.memory.heapUsed - load.server.process.peakHeapUsedBytes,
      serverHeapChangeFromBaselineBytes: serverAfter.process.memory.heapUsed - baseline.server.process.memory.heapUsed } };
  const output = resolve(values.out);
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, JSON.stringify(report, null, 2) + '\n');
  const number = (value: number | null) => value === null ? '—' : value.toFixed(2);
  const mib = (bytes: number) => number(bytes / 2 ** 20);
  console.log(`\n${scenario} | активные бои, пик ${peakRooms}/${rooms} | ${(load.server.process.elapsedMs / 1000).toFixed(1)} с`);
  for (const [label, metrics] of [['Сервер', load.server.process], ['Генератор', load.generator]] as const) {
    console.log(`${label} PID ${metrics.pid} | CPU ${number(metrics.cpuPercent)}% (пик ${number(metrics.sampledPeakCpuPercent)}%) | RSS пик ${mib(metrics.peakRssBytes)} МиБ | Event Loop p99 ${number(metrics.eventLoop.p99Ms)} мс`);
  }
  const { step, terrain, traffic } = load.server;
  console.log(`Шаг mean/p95/p99/max ${[step.meanMs, step.p95Ms, step.p99Ms, step.maxMs].map(number).join('/')} мс | ${number(load.server.simulationHz)} Гц`);
  console.log(`Ходы ${load.server.turns}, выстрелы ${load.server.shots} | вырезы ${terrain.changedCuts}/${terrain.count} | terrain p95 ${number(terrain.p95Ms)} мс | взрывы ${terrain.explosions}, пик ${terrain.peakRoomsWithExplosionIn100Ms} комнат за 100 мс`);
  console.log(`Трафик сервера RX/TX ${mib(traffic.inBytes)}/${mib(traffic.outBytes)} МиБ | ошибки ${stats.errors + load.server.errors} | рассинхронизации ${stats.terrainDesyncs + stats.snapshotDesyncs}`);
  console.log(`После очистки комнат ${after.server.liveRooms} | RSS ${mib(after.server.process.memory.rss)} МиБ | JSON ${output}`);
  if ((scenario === 'burst' && terrain.peakRoomsWithExplosionIn100Ms < Math.min(2, rooms))) {
    console.log('Запланированный всплеск не подтверждён счётчиком взрывов.');
  }
  if (!completed || peakRooms < rooms || !report.cleanup.allRoomsDisposed || stats.errors || load.server.errors || stats.snapshotDesyncs ||
      stats.terrainDesyncs || load.server.step.count === 0) process.exitCode = 1;
} finally {
  controller.abort();
  await Promise.allSettled([...pending.values()]);
  await Promise.all([...active.values()].map(close));
  generator.dispose();
  process.off('SIGINT', stop);
  process.off('SIGTERM', stop);
  if (child.connected && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit');
    child.send({ command: 'shutdown' });
    await Promise.race([exited, sleep(3000, undefined, { ref: false })]);
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}
