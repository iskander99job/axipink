import bubbleTea from '../assets/maps/bubble-tea/map_config.json';
import containerPort from '../assets/maps/container-port/map_config.json';
import undergroundCasino from '../assets/maps/underground-casino/map_config.json';
import { mapIds, type MapId } from '../shared/game/maps/map-ids';

export { mapIds, type MapId } from '../shared/game/maps/map-ids';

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
  'underground-casino': undergroundCasino,
  'bubble-tea': bubbleTea,
  'container-port': containerPort,
} satisfies Record<MapId, MapConfig>;

export function randomMapId(): MapId {
  return mapIds[Math.floor(Math.random() * mapIds.length)];
}
