import { Container, WebGLRenderer } from 'pixi.js';
import backgroundUrl from './generated/background.bin?url';
import terrainUrl from './generated/terrain.bin?url';
import mapConfig from './assets/geometry-map/map_config.json';
import { loadVectorLayer } from './map-mesh';

export async function createRenderer(antialias: boolean) {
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

export async function createMap() {
  const [background, terrain] = await Promise.all([
    loadVectorLayer(backgroundUrl, 'background'),
    loadVectorLayer(terrainUrl, 'terrain'),
  ]);
  if (background.width !== terrain.width || background.height !== terrain.height) {
    throw new Error('Размеры векторных слоёв карты различаются.');
  }
  const world = new Container({ eventMode: 'none' });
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
