import { Container, WebGLRenderer } from 'pixi.js';
import { maps } from '../shared/game/maps/maps';
import type { MapConfig, MapId } from '../shared/game/maps/maps';
import { decodeVectorLayer, validateVectorLayer } from './map-mesh';
import { loadBattleAsset } from './battle-asset-cache';
import { createWaterView } from './water-view';

const layers = import.meta.glob<string>('../generated/client/maps/*/*.bin', {
  eager: true, query: '?url', import: 'default',
});

export async function createRenderer(antialias: boolean, mapConfig: MapConfig) {
  const renderer = new WebGLRenderer();
  try {
    await renderer.init({
      background: mapConfig.background.fallbackColor,
      backgroundAlpha: 1,
      useBackBuffer: false,
      autoDensity: true,
      resolution: 1,
      antialias,
      eventMode: 'none',
    });
  } catch (error) {
    // Pixi's normal destroy assumes every system initialized successfully.
    const systems = renderer.runners.destroy.items.splice(0).reverse() as { destroy(removeView: boolean): void }[];
    for (const system of systems) {
      try { system.destroy(true); } catch { /* Continue tearing down the remaining systems. */ }
    }
    renderer.destroy();
    throw error;
  }
  return renderer;
}

export async function createMap(id: MapId, signal: AbortSignal) {
  const mapConfig: MapConfig = maps[id];
  const backgroundUrl = layers[`../generated/client/maps/${id}/background.bin`];
  const terrainUrl = layers[`../generated/client/maps/${id}/terrain.bin`];
  if (!backgroundUrl || !terrainUrl) throw Error(`Векторные слои карты ${id} недоступны.`);
  const [backgroundData, terrainData] = await Promise.all([
    loadBattleAsset(backgroundUrl, signal, 'Ошибка загрузки фона карты', data =>
      validateVectorLayer(data, 0, data.byteLength, { width: mapConfig.svgWidth, height: mapConfig.svgHeight })),
    loadBattleAsset(terrainUrl, signal, 'Ошибка загрузки визуального грунта', data =>
      validateVectorLayer(data, 0, data.byteLength, { width: mapConfig.worldWidth, height: mapConfig.worldHeight })),
  ]);
  signal.throwIfAborted();

  const world = new Container({ eventMode: 'none' });
  const { waterY, worldWidth, worldHeight } = mapConfig;
  let backgroundArt: ReturnType<typeof decodeVectorLayer> | undefined;
  let terrainArt: ReturnType<typeof decodeVectorLayer> | undefined;
  let backgroundLayer: Container | undefined;
  let water: ReturnType<typeof createWaterView> | undefined;
  function dispose() {
    backgroundLayer?.destroy({ children: true });
    world.destroy({ children: true });
    water?.dispose();
    backgroundArt?.dispose();
    terrainArt?.dispose();
  }

  let terrainLayer: Container;
  try {
    backgroundArt = decodeVectorLayer(backgroundData);
    terrainArt = decodeVectorLayer(terrainData);
    if (backgroundArt.width !== mapConfig.svgWidth || backgroundArt.height !== mapConfig.svgHeight ||
        terrainArt.width !== worldWidth || terrainArt.height !== worldHeight) {
      throw Error('Размеры векторных слоёв карты различаются.');
    }
    backgroundLayer = backgroundArt.instantiate('background');
    terrainLayer = world.addChild(terrainArt.instantiate('terrain'));
    if (waterY !== undefined) {
      water = createWaterView(worldWidth, worldHeight, waterY);
      world.addChild(water.layer);
    }
  } catch (error) {
    dispose();
    throw error;
  }
  const background = backgroundLayer;
  const { width: backgroundWidth, height: backgroundHeight } = backgroundArt;
  return {
    world,
    backgroundLayer: background,
    bringWaterToFront() {
      if (water) world.setChildIndex(water.layer, world.children.length - 1);
    },
    updateWater(delta: number, viewportLeft: number, viewportWidth: number, viewportBottom: number) {
      water?.update(delta, (viewportLeft - world.x) / world.scale.x,
        viewportWidth / world.scale.x, (viewportBottom - world.y) / world.scale.y);
    },
    dispose,
    resizeBackground(width: number, height: number) {
      const scale = Math.max(width / backgroundWidth, height / backgroundHeight);
      background.scale.set(scale);
      background.position.set((width - backgroundWidth * scale) / 2, (height - backgroundHeight * scale) / 2);
    },
    terrainLayer,
    mapWidth: mapConfig.worldWidth,
    mapHeight: mapConfig.worldHeight,
  };
}
