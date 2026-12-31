import { readFile } from 'node:fs/promises';
import { mapIds, maps, type MapId } from '../shared/game/maps/maps';
import type { SolidSource } from '../shared/game/terrain/terrain-state';

export async function loadMapSources(): Promise<ReadonlyMap<MapId, SolidSource>> {
  const sources = await Promise.all(mapIds.map(async id => {
    const source: SolidSource = JSON.parse(await readFile(
      new URL(`../generated/shared/maps/${id}/terrain-solid.json`, import.meta.url), 'utf8',
    ));
    const map = maps[id];
    if (source.width !== map.worldWidth || source.height !== map.worldHeight) {
      throw Error(`Размеры геометрии грунта карты ${id} различаются.`);
    }
    return [id, source] as const;
  }));
  return new Map(sources);
}
