import { Container, Graphics, WebGLRenderer } from 'pixi.js';
import { maps } from './maps';
import type { MapConfig, MapId } from './maps';
import { loadVectorLayer } from './map-mesh';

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
  if (waterY !== undefined) {
    const water = new Graphics({ label: 'water', eventMode: 'none' });
    water.rect(0, waterY, worldWidth, worldHeight - waterY).fill(0x267fae);
    water.moveTo(0, waterY).lineTo(worldWidth, waterY).stroke({ width: 2, color: 0x8ddcec });
    world.addChild(water);
  }
  world.addChild(terrain.layer);
  return {
    world,
    backgroundLayer: background.layer,
    dispose() {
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
