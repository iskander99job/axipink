import { Container, WebGLRenderer } from 'pixi.js';
import backgroundUrl from './generated/background.bin?url';
import terrainUrl from './generated/terrain.bin?url';
import { loadVectorLayer } from './map-mesh';

export async function createRenderer(antialias: boolean) {
  const renderer = new WebGLRenderer();
  await renderer.init({
    background: '#101b2b',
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
  // Rendering the world as the root uses Pixi's root Render Group and its GPU transform.
  const world = new Container({ eventMode: 'none' });
  world.addChild(background.layer, terrain.layer);
  return {
    world,
    terrainLayer: terrain.layer,
    mapWidth: background.width,
    mapHeight: background.height,
    meshStats: {
      vertices: background.vertices + terrain.vertices,
      triangles: background.triangles + terrain.triangles,
    },
  };
}
