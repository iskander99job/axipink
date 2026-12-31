import { loadEnvFile } from 'node:process';

export function loadEnvironment() {
  try {
    loadEnvFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw Error('Не удалось загрузить файл .env.', { cause: error });
    }
  }
}

export function servicePort(name: string, fallback: number) {
  const value = process.env[name];
  if (value === undefined) return fallback;
  const port = Number(value);
  if (!/^\d+$/.test(value) || port < 1 || port > 65_535) {
    throw Error(`${name} должен быть целым числом от 1 до 65535.`);
  }
  return port;
}

export function internalApiKey() {
  const value = process.env.INTERNAL_API_KEY;
  if (!value || !/^[!-~]{32,}$/.test(value) || value === process.env.JWT_SECRET || value === process.env.MAX_BOT_TOKEN) {
    throw Error('INTERNAL_API_KEY должен быть отдельным секретом длиной не менее 32 ASCII-символов без пробелов.');
  }
  return value;
}
