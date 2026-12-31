import { Container } from 'pixi.js';
import { createStencilMesh } from './map-mesh';
import { loadBattleAsset } from './battle-asset-cache';
import { polygonScale, TerrainPolygons } from '../shared/game/terrain/terrain-polygons';
import type { Ring } from '../shared/game/terrain/terrain-polygons';
import { TerrainState } from '../shared/game/terrain/terrain-state';
import type { Chunk, SolidSource } from '../shared/game/terrain/terrain-state';
import wasmUrl from 'clipper2-wasm/dist/es/clipper2z.wasm?url';
import { maps, type MapId } from '../shared/game/maps/maps';
import type { MainModule } from 'clipper2-wasm/dist/clipper2z';

const sources = import.meta.glob<string>('../generated/shared/maps/*/terrain-solid.json', {
  eager: true, query: '?url', import: 'default',
});

const decoder = new TextDecoder('utf-8', { fatal: true });
let clipperReady: Promise<MainModule> | undefined;

function parseSource(data: ArrayBuffer): SolidSource {
  return JSON.parse(decoder.decode(data)) as SolidSource;
}

function validateSource(source: SolidSource, id: MapId) {
  const { worldWidth, worldHeight } = maps[id];
  if (source?.width !== worldWidth || source.height !== worldHeight ||
      !Number.isSafeInteger(source.chunkSize) || source.chunkSize <= 0 || !Array.isArray(source.chunks)) {
    throw Error('Некорректная геометрия грунта.');
  }
  const columns = Math.ceil(worldWidth / source.chunkSize);
  const rows = Math.ceil(worldHeight / source.chunkSize);
  const occupied = new Set<number>();
  for (const chunk of source.chunks) {
    if (!chunk || !Number.isSafeInteger(chunk.column) || chunk.column < 0 || chunk.column >= columns ||
        !Number.isSafeInteger(chunk.row) || chunk.row < 0 || chunk.row >= rows ||
        !Array.isArray(chunk.rings) || !chunk.rings.every(ring => Array.isArray(ring) &&
          ring.length >= 6 && ring.length % 2 === 0 &&
          ring.every(coordinate => Number.isFinite(coordinate) && Number.isSafeInteger(Math.round(coordinate * polygonScale))))) {
      throw Error('Некорректный чанк исходной геометрии грунта.');
    }
    const key = chunk.row * columns + chunk.column;
    if (occupied.has(key)) throw Error('Повторяющийся чанк исходной геометрии грунта.');
    occupied.add(key);
  }
}

type StencilMesh = ReturnType<typeof createStencilMesh>;

function destroyMesh(mesh: StencilMesh) {
  const { geometry, shader } = mesh;
  mesh.destroy();
  geometry.destroy(true);
  shader?.destroy();
}

export class DestructibleTerrain extends TerrainState {
  private readonly meshes = new Map<Chunk, StencilMesh>();
  private readonly stencil = new Container({ label: 'terrain-cuts', eventMode: 'none' });

  private constructor(private readonly world: Container, private readonly visual: Container,
    polygons: TerrainPolygons, source: SolidSource) {
    super(polygons, source);
  }

  static async loadSource(id: MapId, signal: AbortSignal) {
    const solidUrl = sources[`../generated/shared/maps/${id}/terrain-solid.json`];
    if (!solidUrl) throw Error(`Геометрия грунта карты ${id} недоступна.`);
    let source: SolidSource | undefined;
    const data = await loadBattleAsset(solidUrl, signal, 'Геометрия грунта недоступна', bytes => {
      source = parseSource(bytes);
      validateSource(source, id);
    });
    signal.throwIfAborted();
    return source ?? parseSource(data);
  }

  static async loadClipper(signal: AbortSignal) {
    signal.throwIfAborted();
    // Only the module is shared. Each operation allocates and frees its own WASM paths.
    clipperReady ??= import('clipper2-wasm/dist/es/clipper2z.js')
      .then(({ default: createClipper }) => createClipper({ locateFile: () => wasmUrl }))
      .catch((error: unknown) => {
        clipperReady = undefined;
        throw error;
      });
    const clipper = await clipperReady;
    signal.throwIfAborted();
    return new TerrainPolygons(clipper);
  }

  static create(world: Container, visual: Container, width: number, height: number,
    polygons: TerrainPolygons, source: SolidSource) {
    if (source.width !== width || source.height !== height) throw Error('Размеры геометрии грунта различаются.');
    return new DestructibleTerrain(world, visual, polygons, source);
  }

  protected override prepare(updates: readonly { chunk: Chunk; remaining: readonly Ring[] }[]) {
    const meshes = new Map<Chunk, StencilMesh>();
    try {
      for (const { chunk, remaining } of updates) {
        if (remaining === chunk.initial) continue;
        const result = this.polygons.removedMesh(chunk.initial, remaining);
        if (result.indices.length) meshes.set(chunk, createStencilMesh(result.positions, result.indices));
      }
    } catch (error) {
      for (const mesh of meshes.values()) destroyMesh(mesh);
      throw error;
    }
    for (const { chunk } of updates) {
      const previous = this.meshes.get(chunk);
      if (previous) destroyMesh(previous);
      const mesh = meshes.get(chunk);
      if (mesh) this.meshes.set(chunk, this.stencil.addChild(mesh));
      else this.meshes.delete(chunk);
    }
    if (this.meshes.size && !this.stencil.parent) {
      this.world.addChild(this.stencil);
      this.visual.setMask({ mask: this.stencil, inverse: true });
    } else if (!this.meshes.size && this.stencil.parent) {
      this.visual.setMask({ mask: null });
      this.stencil.removeFromParent();
    }
  }

  override dispose() {
    super.dispose();
    this.stencil.destroy();
  }
}
