import { readFile } from 'node:fs/promises';
import { mapIds, maps } from '../src/maps';
import type { SolidSource } from '../src/terrain-state';

export async function loadMapSources() {
  const sources = await Promise.all(mapIds.map(async (id) => {
    const source: SolidSource = JSON.parse(await readFile(
      new URL(`../src/generated/maps/${id}/terrain-solid.json`, import.meta.url), 'utf8',
    ));
    const map = maps[id];
    if (source.width !== map.worldWidth || source.height !== map.worldHeight) {
      throw Error(`Размеры геометрии грунта карты ${id} различаются.`);
    }
    return [id, source] as const;
  }));
  return new Map(sources);
}
