import { readdir, readFile, rm } from 'node:fs/promises';
import { compile, encode, mapTolerance } from './svg-compiler.mjs';
import { transformPaths } from './svg-polygons.mjs';
import { compileSolidChunks } from './solid-chunks.mjs';
import { clientDir, sharedDir, writeGenerated } from './generated.mjs';

const mapsDir = new URL('../assets/maps/', import.meta.url);

export async function compileMaps({ client = false } = {}) {
  const mapIds = new Set((await readdir(mapsDir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory()).map((entry) => entry.name));
  if (!mapIds.size) throw Error('No maps found in assets/maps/');
  for (const id of mapIds) await compileMap(id, client);
  for (const dir of client ? [sharedDir, clientDir] : [sharedDir]) {
    const maps = new URL('maps/', dir);
    for (const entry of await readdir(maps, { withFileTypes: true })) {
      if (entry.isDirectory() && !mapIds.has(entry.name)) {
        await rm(new URL(`${encodeURIComponent(entry.name)}/`, maps), { recursive: true, force: true });
      }
    }
  }
}

async function compileMap(id, client) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) throw Error(`Invalid map ID: ${id}`);
  const assetDir = new URL(`${id}/`, mapsDir);
  const map = JSON.parse(await readFile(new URL('map_config.json', assetDir), 'utf8'));
  const { worldWidth, worldHeight, svgWidth, svgHeight } = map;
  const { scale, offsetX, offsetY } = map.terrainTransform;
  if (![worldWidth, worldHeight, svgWidth, svgHeight].every((n) => Number.isSafeInteger(n) && n > 0) ||
      !Number.isFinite(scale) || scale <= 0 || !Number.isFinite(offsetX) || !Number.isFinite(offsetY)) {
    throw Error(`Invalid dimensions or terrain transform for map ${id}`);
  }
  if (map.waterY !== undefined && (!Number.isFinite(map.waterY) || map.waterY < 0 || map.waterY >= worldHeight)) {
    throw Error(`Invalid water level for map ${id}`);
  }
  if (map.spawnCoordinateSpace !== 'world' || map.spawnAnchor !== 'feet' ||
      !map.spawnPoints.every(({ x, y }) => Number.isFinite(x) && x > 0 && x < worldWidth &&
        Number.isFinite(y) && y > 0 && y < worldHeight) ||
      !map.spawnPoints.some(({ x }) => x < worldWidth / 2) ||
      !map.spawnPoints.some(({ x }) => x > worldWidth / 2)) {
    throw Error(`Expected world-space foot spawn points on both sides of map ${id}`);
  }
  const worldScale = Math.min(worldWidth / svgWidth, worldHeight / svgHeight);
  const transform = { scale: scale * worldScale, offsetX, offsetY };
  // Clip shifted terrain in SVG space before building either mesh or collision polygons.
  const terrainClip = {
    left: -offsetX / transform.scale, top: -offsetY / transform.scale,
    right: (worldWidth - offsetX) / transform.scale, bottom: (worldHeight - offsetY) / transform.scale,
  };
  for (const name of client ? ['background', 'terrain'] : ['terrain']) {
    try {
      const isTerrain = name === 'terrain';
      const source = await readFile(new URL(`${name}.svg`, assetDir), 'utf8');
      const [layer] = compile(source, {
        collectSolid: isTerrain,
        mesh: client,
        tolerance: mapTolerance / (isTerrain ? transform.scale : 1),
        worldClip: isTerrain ? terrainClip : undefined,
      });
      if (layer.width !== svgWidth || layer.height !== svgHeight || layer.viewBox !== map.viewBox) {
        throw Error('SVG canvas differs from map_config.json');
      }
      if (isTerrain) {
        const paths = transformPaths(layer.solidPaths, transform.scale, transform.offsetX, transform.offsetY);
        const solid = compileSolidChunks(paths, worldWidth, worldHeight);
        await writeGenerated(new URL(`maps/${id}/terrain-solid.json`, sharedDir), JSON.stringify(solid));
        layer.width = worldWidth;
        layer.height = worldHeight;
        console.log(`${id} terrain: ${solid.chunks.length} solid chunks`);
      }
      if (!client) continue;
      const bytes = encode(layer, isTerrain ? transform : undefined);
      await writeGenerated(new URL(`maps/${id}/${name}.bin`, clientDir), bytes);
      console.log(`${id} ${name}: ${bytes.readUInt32LE(8)} mesh batches, ${bytes.length} bytes`);
    } catch (cause) {
      throw Error(`Failed to compile ${id}/${name}.svg`, { cause });
    }
  }
}
