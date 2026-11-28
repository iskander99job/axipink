import { Container } from 'pixi.js';
import { createStencilMesh } from './map-mesh';
import { loadClipper, ringFromWorld } from './terrain-polygons';
import type { Ring, TerrainPolygons } from './terrain-polygons';
import solidUrl from './generated/terrain-solid.json?url';

interface SolidSource {
  width: number;
  height: number;
  chunkSize: number;
  chunks: { column: number; row: number; rings: number[][] }[];
}

type StencilMesh = ReturnType<typeof createStencilMesh>;

export interface SolidChunk {
  readonly column: number;
  readonly row: number;
  readonly remaining: readonly Ring[];
}

export interface TerrainChange {
  chunks: readonly SolidChunk[];
  restored: boolean;
  differenceMs: number;
  triangulationMs: number;
}

interface Chunk extends SolidChunk {
  initial: readonly Ring[];
  remaining: readonly Ring[];
  mesh?: StencilMesh;
}

function destroyMesh(mesh: StencilMesh) {
  const { geometry, shader } = mesh;
  mesh.destroy();
  geometry.destroy(true);
  shader?.destroy();
}

export class DestructibleTerrain {
  private readonly chunks = new Map<number, Chunk>();
  private readonly listeners = new Set<(change: TerrainChange) => void>();
  private readonly changed = new Set<Chunk>();
  private readonly stencil = new Container({ label: 'terrain-cuts', eventMode: 'none' });
  readonly columns: number;
  readonly rows: number;
  readonly chunkSize: number;

  private constructor(
    private readonly world: Container,
    private readonly visual: Container,
    private readonly polygons: TerrainPolygons,
    source: SolidSource,
  ) {
    this.chunkSize = source.chunkSize;
    this.columns = Math.ceil(source.width / this.chunkSize);
    this.rows = Math.ceil(source.height / this.chunkSize);
    for (const { column, row, rings } of source.chunks) {
      const initial = rings.map(ringFromWorld);
      this.chunks.set(row * this.columns + column, { column, row, initial, remaining: initial });
    }
  }

  static async load(world: Container, visual: Container, width: number, height: number) {
    const [response, polygons] = await Promise.all([fetch(solidUrl), loadClipper()]);
    if (!response.ok) throw Error(`Геометрия грунта недоступна: HTTP ${response.status}`);
    const source = await response.json() as SolidSource;
    if (source.width !== width || source.height !== height) throw Error('Размеры геометрии грунта различаются.');
    return new DestructibleTerrain(world, visual, polygons, source);
  }

  solidChunks(): Iterable<SolidChunk> { return this.chunks.values(); }

  solidChunk(column: number, row: number): SolidChunk | undefined {
    if (column < 0 || column >= this.columns || row < 0 || row >= this.rows) return;
    return this.chunks.get(row * this.columns + column);
  }

  onChange(listener: (change: TerrainChange) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  cut(x: number, y: number, radius: number) {
    if (![x, y, radius].every(Number.isFinite) || radius <= 0) return 0;
    const firstColumn = Math.max(0, Math.floor((x - radius) / this.chunkSize));
    const lastColumn = Math.min(this.columns - 1, Math.floor((x + radius) / this.chunkSize));
    const firstRow = Math.max(0, Math.floor((y - radius) / this.chunkSize));
    const lastRow = Math.min(this.rows - 1, Math.floor((y + radius) / this.chunkSize));
    if (firstColumn > lastColumn || firstRow > lastRow) return 0;

    // Same circle polygon in every affected chunk, with a subpixel approximation at max zoom.
    const step = 2 * Math.acos(1 - Math.min(1, 0.0125 / radius));
    const segments = Math.max(12, Math.ceil(2 * Math.PI / step / 4) * 4);
    const points: number[] = [];
    for (let i = 0; i < segments; i++) {
      const angle = i * 2 * Math.PI / segments;
      points.push(x + radius * Math.cos(angle), y + radius * Math.sin(angle));
    }
    const crater = ringFromWorld(points);
    const updates: { chunk: Chunk; remaining: Ring[]; mesh: StencilMesh }[] = [];

    let differenceMs = 0;
    let triangulationMs = 0;
    try {
      for (let row = firstRow; row <= lastRow; row++) {
        for (let column = firstColumn; column <= lastColumn; column++) {
          const chunk = this.chunks.get(row * this.columns + column);
          if (!chunk?.remaining.length) continue;
          const start = performance.now();
          const remaining = this.polygons.difference(chunk.remaining, crater);
          differenceMs += performance.now() - start;
          if (!remaining) continue;
          const result = this.polygons.removedMesh(chunk.initial, remaining);
          const { positions, indices } = result;
          differenceMs += result.differenceMs;
          triangulationMs += result.triangulationMs;
          if (!indices.length) throw Error('Не удалось триангулировать область выреза.');
          updates.push({ chunk, remaining, mesh: createStencilMesh(positions, indices) });
        }
      }
    } catch (error) {
      for (const { mesh } of updates) destroyMesh(mesh);
      throw error;
    }
    if (!updates.length) return 0;

    // The intact map renders without an extra stencil pass.
    if (this.changed.size === 0) {
      this.world.addChild(this.stencil);
      this.visual.setMask({ mask: this.stencil, inverse: true });
    }
    for (const { chunk, remaining, mesh } of updates) {
      if (chunk.mesh) destroyMesh(chunk.mesh);
      chunk.remaining = remaining;
      chunk.mesh = this.stencil.addChild(mesh);
      this.changed.add(chunk);
    }
    const change = { chunks: updates.map(({ chunk }) => chunk), restored: false, differenceMs, triangulationMs };
    for (const listener of this.listeners) listener(change);
    return updates.length;
  }

  dispose() {
    this.reset();
    this.stencil.destroy();
    this.listeners.clear();
  }

  reset() {
    if (!this.changed.size) return;
    this.visual.setMask({ mask: null });
    for (const chunk of this.changed) {
      if (chunk.mesh) destroyMesh(chunk.mesh);
      chunk.mesh = undefined;
      chunk.remaining = chunk.initial;
    }
    this.stencil.removeFromParent();
    const change = { chunks: [...this.changed], restored: true, differenceMs: 0, triangulationMs: 0 };
    this.changed.clear();
    for (const listener of this.listeners) listener(change);
  }
}
