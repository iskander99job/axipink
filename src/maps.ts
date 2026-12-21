import skatepark from './assets/maps/skatepark/map_config.json';
import testpark from './assets/maps/testpark/map_config.json';

export interface MapConfig {
  worldWidth: number;
  worldHeight: number;
  waterY?: number;
  svgWidth: number;
  svgHeight: number;
  spawnPoints: readonly { x: number; y: number }[];
  background: { fallbackColor: string };
}

export const maps = {
  skatepark,
  testpark,
} satisfies Record<string, MapConfig>;

export type MapId = keyof typeof maps;
export const mapIds = Object.keys(maps) as MapId[];

export const mapNames: Record<MapId, string> = { skatepark: 'Skatepark', testpark: 'Testpark' };

export function nextMapId(current: MapId): MapId {
  return mapIds[(mapIds.indexOf(current) + 1) % mapIds.length];
}
