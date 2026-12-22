import { readFile } from 'node:fs/promises';
import { activeMapId, maps } from '../src/maps';
import type { SolidSource } from '../src/terrain-state';

export async function loadMapSource(): Promise<SolidSource> {
  const source: SolidSource = JSON.parse(await readFile(
    new URL(`../src/generated/maps/${activeMapId}/terrain-solid.json`, import.meta.url), 'utf8',
  ));
  const map = maps[activeMapId];
  if (source.width !== map.worldWidth || source.height !== map.worldHeight) {
    throw Error(`Размеры геометрии грунта карты ${activeMapId} различаются.`);
  }
  return source;
}
