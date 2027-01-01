import { mkdir, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { gameShutdownMs, loadServiceConfig } from '../shared/backend/service-config.ts';

const { api, game } = loadServiceConfig();
const count = Number(process.env.COLYSEUS_PROCESSES ?? 2);
if (!Number.isSafeInteger(count) || count < 1 || game.port + count - 1 > 65535) {
  throw Error('Проверьте COLYSEUS_PROCESSES и диапазон портов от COLYSEUS_GAME_SERVER_PORT до 65535.');
}
const { values } = parseArgs({ options: { drain: { type: 'string' } } });
const drain = Number(values.drain ?? 0);
if (values.drain !== undefined && (!Number.isInteger(drain) || drain < 1 || drain > count || count === 1)) {
  throw Error('Для --drain нужен номер существующего процесса и хотя бы один другой процесс.');
}

const internal = new URL(game.url);
if (internal.protocol !== 'http:' || internal.hostname !== '127.0.0.1' || !internal.port ||
    api.url !== `http://127.0.0.1:${api.port}`) {
  throw Error('Для PM2 укажите HTTP-адреса на 127.0.0.1. Порт FASTIFY_API_URL должен совпадать с FASTIFY_API_PORT.');
}
const publicUrl = URL.parse(process.env.CLIENT_GAME_SERVER_URL?.trim() || process.env.CLIENT_API_URL?.trim() || '');
if (!publicUrl || !['https:', 'wss:', 'http:', 'ws:'].includes(publicUrl.protocol) ||
    publicUrl.username || publicUrl.password || publicUrl.pathname !== '/' || publicUrl.search || publicUrl.hash) {
  throw Error('Укажите публичный CLIENT_GAME_SERVER_URL или CLIENT_API_URL без пути и параметров.');
}

const workers = Array.from({ length: count }, (_, index) => ({
  port: game.port + index, id: index + 1,
}));
const ports = [api.port, Number(internal.port), ...workers.map(worker => worker.port)];
if (new Set(ports).size !== ports.length) {
  throw Error('Порты API, внутреннего Nginx и игровых процессов должны различаться. Пример COLYSEUS_API_URL=http://127.0.0.1:2566.');
}

// Run Node directly so the process receiving PM2 signals owns its rooms.
// Secrets stay in the runtime environment or .env, outside generated files.
function app(name, entry, killTimeout, env = {}) {
  return {
    name, cwd: process.cwd(), script: process.execPath, interpreter: 'none',
    args: ['--import', 'tsx', entry], exec_mode: 'fork', instances: 1,
    wait_ready: true, listen_timeout: 30_000, kill_timeout: killTimeout, restart_delay: 1000,
    env: { NODE_ENV: 'production', SERVICE_BIND_HOST: '127.0.0.1', ...env },
  };
}

const apps = [
  app('axipink-api', 'api/main.ts', 30_000),
  ...workers.map(({ id, port }) => app(`axipink-game-${id}`, 'server/index.ts', gameShutdownMs + 15_000, {
    COLYSEUS_GAME_SERVER_PORT: String(port),
    COLYSEUS_PUBLIC_ADDRESS: `${publicUrl.host}/game/${id}`,
  })),
];

// Only fixed loopback destinations are allowed. The WebSocket transport reads
// the last two path segments, so no URI rewrite or query reconstruction is needed.
const http = `# Include inside http {}
upstream axipink_control {
${workers.map(({ port, id }) => `    server 127.0.0.1:${port} ${id === drain ? 'down' : 'max_fails=1 fail_timeout=3s'};`).join('\n')}
}

map $uri $axipink_worker {
    default "";
${workers.map(({ id, port }) => `    ~^/game/${id}/[A-Za-z0-9_-]+/[a-fA-F0-9-]+$ 127.0.0.1:${port};`).join('\n')}
}

server {
    listen 127.0.0.1:${internal.port};
    location ^~ /internal/duels/ {
        proxy_pass http://axipink_control;
        proxy_connect_timeout 300ms;
        proxy_read_timeout 16s;
        # No retry of a POST already sent to a worker.
        proxy_next_upstream error timeout;
    }
    location / { return 404; }
}
`;

const routes = `# Include inside the public HTTPS server {}
location ^~ /internal/ { return 404; }

location ^~ /api/ {
    proxy_set_header X-API-Key "";
    proxy_pass http://127.0.0.1:${api.port};
}

location ^~ /game/ {
    if ($axipink_worker = "") { return 404; }
    if ($request_method != GET) { return 405; }
    if ($http_upgrade !~* "^websocket$") { return 404; }
    access_log off;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-API-Key "";
    proxy_next_upstream off;
    proxy_pass http://$axipink_worker;
}
`;

// During a rolling stop only the internal pool changes. Existing seats and
// reconnects must still route to the draining worker until PM2 reports stopped.
const out = new URL('../generated/deploy/', import.meta.url);
await mkdir(out, { recursive: true });
await writeFile(new URL('ecosystem.config.json', out), JSON.stringify({ apps }, null, 2) + '\n');
await writeFile(new URL('http.conf', out), http);
await writeFile(new URL('routes.conf', out), routes);
if (drain) console.info(`Процесс ${drain} исключён из внутреннего пула Nginx. Маршрут WebSocket сохранён.`);
console.info(`generated/deploy: Fastify ${api.port}, Nginx ${internal.port}, Colyseus ${workers.map(w => w.port).join(', ')}`);
