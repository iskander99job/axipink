import geometryMap from './assets/maps/geometry-map/map_config.json';
import amusementPark from './assets/maps/amusement-park/map_config.json';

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
  'geometry-map': geometryMap,
  'amusement-park': amusementPark,
} satisfies Record<string, MapConfig>;

export type MapId = keyof typeof maps;
export const mapIds = Object.keys(maps) as MapId[];

export function randomMapId(random = Math.random): MapId {
  return mapIds[Math.floor(random() * mapIds.length)];
}
