import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';

export const clientDir = new URL('../generated/client/', import.meta.url);
export const sharedDir = new URL('../generated/shared/', import.meta.url);

// Include unchanged outputs too, but never pick up stale files left by an older build.
const outputs = new Map();
export async function writeGenerated(target, data) {
  const bytes = typeof data === 'string' ? Buffer.from(data) : data;
  await writeIfChanged(target, bytes);
  outputs.set(target.href, bytes.length);
}

export async function writeManifest(dir) {
  const files = {};
  for (const [url, size] of outputs) {
    if (url.startsWith(dir.href)) files[url.slice(dir.href.length)] = size;
  }
  await writeIfChanged(new URL('manifest.json', dir), Buffer.from(JSON.stringify(files, null, 2) + '\n'));
}

// Concurrent builds publish complete files only. Keep unchanged files stable for Vite.
async function writeIfChanged(target, bytes) {
  try {
    if ((await readFile(target)).equals(bytes)) return;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const dir = new URL('.', target);
  await mkdir(dir, { recursive: true });
  const temporary = new URL(`.${randomUUID()}.tmp`, dir);
  try {
    await writeFile(temporary, bytes, { flag: 'wx' });
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}
