import { Container } from 'pixi.js';
import { createStencilMesh } from './map-mesh';
import { TerrainPolygons } from './terrain-polygons';
import type { Ring } from './terrain-polygons';
import { TerrainState } from './terrain-state';
import type { Chunk, SolidSource } from './terrain-state';
import wasmUrl from 'clipper2-wasm/dist/es/clipper2z.wasm?url';
import type { MapId } from './maps';

const sources = import.meta.glob<string>('./generated/maps/*/terrain-solid.json', {
  eager: true, query: '?url', import: 'default',
});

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
    const solidUrl = sources[`./generated/maps/${id}/terrain-solid.json`];
    if (!solidUrl) throw Error(`Геометрия грунта карты ${id} недоступна.`);
    const response = await fetch(solidUrl, { signal });
    if (!response.ok) throw Error(`Геометрия грунта недоступна: HTTP ${response.status}`);
    return await response.json() as SolidSource;
  }

  static async loadClipper(signal: AbortSignal) {
    const { default: createClipper } = await import('clipper2-wasm/dist/es/clipper2z.js');
    signal.throwIfAborted();
    return new TerrainPolygons(await createClipper({ locateFile: () => wasmUrl }));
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
