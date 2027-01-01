import { loadEnvFile } from 'node:process';

export const gameDrainMs = 10 * 60_000;
export const gameShutdownMs = gameDrainMs + 15_000;

export function loadEnvironment() {
  try {
    loadEnvFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw Error('Не удалось загрузить файл .env.', { cause: error });
    }
  }
}

function servicePort(name: string, fallback: number) {
  const value = process.env[name];
  if (value === undefined) return fallback;
  const port = Number(value);
  if (!/^\d+$/.test(value) || port < 1 || port > 65_535) {
    throw Error(`${name} должен быть целым числом от 1 до 65535.`);
  }
  return port;
}

function internalApiKey() {
  const value = process.env.INTERNAL_API_KEY;
  if (!value || !/^[!-~]{32,}$/.test(value) || value === process.env.JWT_SECRET || value === process.env.MAX_BOT_TOKEN) {
    throw Error('INTERNAL_API_KEY должен быть отдельным секретом длиной не менее 32 ASCII-символов без пробелов.');
  }
  return value;
}

function serviceUrl(name: 'FASTIFY_API_URL' | 'COLYSEUS_API_URL') {
  const value = process.env[name];
  const url = value && URL.parse(value);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
    throw Error(`${name} должен содержать HTTP(S)-адрес без пути и параметров.`);
  }
  return url.origin;
}

export function loadServiceConfig() {
  loadEnvironment();
  const host = process.env.SERVICE_BIND_HOST ?? '0.0.0.0';
  if (host !== '0.0.0.0' && host !== '127.0.0.1') throw Error('SERVICE_BIND_HOST должен быть 127.0.0.1 или 0.0.0.0.');
  return {
    host,
    api: { port: servicePort('FASTIFY_API_PORT', 3000), url: serviceUrl('FASTIFY_API_URL') },
    game: { port: servicePort('COLYSEUS_GAME_SERVER_PORT', 2567), url: serviceUrl('COLYSEUS_API_URL') },
    internalApiKey: internalApiKey(),
  };
}
