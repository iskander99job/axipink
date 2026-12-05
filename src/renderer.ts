import { Container, WebGLRenderer } from 'pixi.js';
import { maps } from './maps';
import type { MapConfig, MapId } from './maps';
import { loadVectorLayer } from './map-mesh';
import { createWaterView } from './water-view';

const layers = import.meta.glob<string>('./generated/maps/*/*.bin', {
  eager: true, query: '?url', import: 'default',
});

export async function createRenderer(antialias: boolean, mapConfig: MapConfig) {
  const renderer = new WebGLRenderer();
  await renderer.init({
    background: mapConfig.background.fallbackColor,
    backgroundAlpha: 1,
    useBackBuffer: false,
    autoDensity: true,
    resolution: 1,
    antialias,
    eventMode: 'none',
  });
  return renderer;
}

export async function createMap(id: MapId) {
  const mapConfig: MapConfig = maps[id];
  const backgroundUrl = layers[`./generated/maps/${id}/background.bin`];
  const terrainUrl = layers[`./generated/maps/${id}/terrain.bin`];
  if (!backgroundUrl || !terrainUrl) throw Error(`Векторные слои карты ${id} недоступны.`);
  const [background, terrain] = await Promise.all([
    loadVectorLayer(backgroundUrl, 'background'),
    loadVectorLayer(terrainUrl, 'terrain'),
  ]);
  if (background.width !== mapConfig.svgWidth || background.height !== mapConfig.svgHeight ||
      terrain.width !== mapConfig.worldWidth || terrain.height !== mapConfig.worldHeight) {
    background.dispose();
    terrain.dispose();
    throw new Error('Размеры векторных слоёв карты различаются.');
  }
  const world = new Container({ eventMode: 'none' });
  const { waterY, worldWidth, worldHeight } = mapConfig;
  const water = waterY === undefined ? undefined : createWaterView(worldWidth, worldHeight, waterY);
  world.addChild(terrain.layer);
  if (water) world.addChild(water.layer);
  return {
    world,
    backgroundLayer: background.layer,
    bringWaterToFront() {
      if (water) world.setChildIndex(water.layer, world.children.length - 1);
    },
    updateWater(delta: number, viewportLeft: number, viewportWidth: number, viewportBottom: number) {
      water?.update(delta, (viewportLeft - world.x) / world.scale.x,
        viewportWidth / world.scale.x, (viewportBottom - world.y) / world.scale.y);
    },
    dispose() {
      water?.dispose();
      background.dispose();
      terrain.dispose();
    },
    resizeBackground(width: number, height: number) {
      const scale = Math.max(width / background.width, height / background.height);
      background.layer.scale.set(scale);
      background.layer.position.set((width - background.width * scale) / 2, (height - background.height * scale) / 2);
    },
    terrainLayer: terrain.layer,
    mapWidth: mapConfig.worldWidth,
    mapHeight: mapConfig.worldHeight,
    meshStats: {
      vertices: background.vertices + terrain.vertices,
      triangles: background.triangles + terrain.triangles,
    },
  };
}
