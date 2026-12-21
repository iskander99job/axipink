import skatepark from './assets/maps/skatepark/map_config.json';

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
} satisfies Record<string, MapConfig>;

export type MapId = keyof typeof maps;
export const mapIds = Object.keys(maps) as MapId[];

export function randomMapId(random = Math.random): MapId {
  return mapIds[Math.floor(random() * mapIds.length)];
}
