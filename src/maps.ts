import arcadeWorld from './assets/maps/arcade-world/map_config.json';
import geometryMap from './assets/maps/geometry-map/map_config.json';
import mechanicalArchipelago from './assets/maps/mechanical-archipelago/map_config.json';

export interface MapConfig {
  worldWidth: number;
  worldHeight: number;
  svgWidth: number;
  svgHeight: number;
  spawnPoints: readonly { x: number; y: number }[];
  background: { fallbackColor: string };
}

export const maps = {
  'arcade-world': arcadeWorld,
  'geometry-map': geometryMap,
  'mechanical-archipelago': mechanicalArchipelago,
} satisfies Record<string, MapConfig>;

export type MapId = keyof typeof maps;
export const mapIds = Object.keys(maps) as MapId[];

export function randomMapId(): MapId {
  return mapIds[Math.floor(Math.random() * mapIds.length)];
}
