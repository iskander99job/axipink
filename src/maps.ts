import undergroundCasino from './assets/maps/underground-casino/map_config.json';

export interface MapConfig {
  worldWidth: number;
  worldHeight: number;
  waterY?: number;
  svgWidth: number;
  svgHeight: number;
  spawnPoints: readonly { x: number; y: number }[];
  background: { fallbackColor: string };
}

export const activeMapId = 'underground-casino';
export type MapId = typeof activeMapId;

export const maps = {
  [activeMapId]: undergroundCasino,
} satisfies Record<MapId, MapConfig>;
