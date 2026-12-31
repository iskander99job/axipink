import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';

export const clientDir = new URL('../generated/client/', import.meta.url);
export const sharedDir = new URL('../generated/shared/', import.meta.url);

// Concurrent builds publish complete files only. Keep unchanged files stable for Vite.
export async function writeGenerated(target, data) {
  const bytes = typeof data === 'string' ? Buffer.from(data) : data;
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
