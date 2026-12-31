import { readFile, stat } from 'node:fs/promises';
import { clientDir, sharedDir } from './generated.mjs';

const app = process.argv[2];
if (app !== 'client' && app !== 'server') throw Error('Укажите client или server.');

async function check(dir) {
  const manifest = new URL('manifest.json', dir);
  const files = JSON.parse(await readFile(manifest, 'utf8'));
  if (!files || typeof files !== 'object' || Array.isArray(files) || !Object.keys(files).length) {
    throw Error(`Некорректный список файлов в ${manifest.pathname}`);
  }
  for (const [path, size] of Object.entries(files)) {
    const file = new URL(path, dir);
    if (!file.href.startsWith(dir.href)) throw Error(`Некорректный путь в ${manifest.pathname}`);
    const info = await stat(file);
    if (!info.isFile() || !info.size || info.size !== size) {
      throw Error(`Повреждён файл ${file.pathname}`);
    }
  }
}

try {
  await check(sharedDir);
  if (app === 'client') await check(clientDir);
} catch (error) {
  const command = app === 'client' ? 'assets' : 'assets:shared';
  const reason = error.code === 'ENOENT' ? `Отсутствует файл ${error.path}` : error.message;
  console.error(`Ресурсы не готовы. ${reason}`);
  console.error(`Выполните npm run ${command}, затем npm run ${app}.`);
  process.exitCode = 1;
}
