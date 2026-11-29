import { ringFromWorld } from './terrain-polygons';
import type { Ring, TerrainPolygons } from './terrain-polygons';
import type { Segment } from './terrain-boundary';
import type { Point } from './weapon-config';

export interface SolidSource {
  width: number;
  height: number;
  chunkSize: number;
  chunks: { column: number; row: number; rings: number[][] }[];
}

export interface SolidChunk {
  readonly column: number;
  readonly row: number;
  readonly remaining: readonly Ring[];
}

export interface TerrainCut extends Point { radius: number; to?: Point; arcTolerance?: number }

export interface TerrainChange {
  chunks: readonly SolidChunk[];
  restored: boolean;
  differenceMs: number;
  triangulationMs: number;
}

export interface Chunk extends SolidChunk {
  initial: readonly Ring[];
  remaining: readonly Ring[];
}

export class TerrainState {
  private readonly chunks = new Map<number, Chunk>();
  private readonly listeners = new Set<(change: TerrainChange) => void>();
  private readonly changed = new Set<Chunk>();
  readonly columns: number;
  readonly rows: number;
  readonly chunkSize: number;

  constructor(
    protected readonly polygons: TerrainPolygons,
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

  solidChunks(): Iterable<SolidChunk> { return this.chunks.values(); }

  solidChunk(column: number, row: number): Chunk | undefined {
    if (column < 0 || column >= this.columns || row < 0 || row >= this.rows) return;
    return this.chunks.get(row * this.columns + column);
  }

  separateCapsule(position: Point, edges: Iterable<Segment>, halfSegment: number, radius: number) {
    const rings = Array.from(this.chunks.values()).flatMap(({ remaining }) => remaining);
    return this.polygons.separateCapsule(position, rings, edges, halfSegment, radius);
  }

  onChange(listener: (change: TerrainChange) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  cut(x: number, y: number, radius: number) {
    return this.cutBatch([{ x, y, radius }]);
  }

  cutBatch(cuts: readonly TerrainCut[]) {
    const byChunk = new Map<Chunk, Ring[]>();
    for (const { x, y, radius, to, arcTolerance = 0.0125 } of cuts) {
      const endX = to?.x ?? x, endY = to?.y ?? y;
      if (![x, y, endX, endY, radius].every(Number.isFinite) || radius <= 0) continue;
      const firstColumn = Math.max(0, Math.floor((Math.min(x, endX) - radius) / this.chunkSize));
      const lastColumn = Math.min(this.columns - 1, Math.floor((Math.max(x, endX) + radius) / this.chunkSize));
      const firstRow = Math.max(0, Math.floor((Math.min(y, endY) - radius) / this.chunkSize));
      const lastRow = Math.min(this.rows - 1, Math.floor((Math.max(y, endY) + radius) / this.chunkSize));
      if (firstColumn > lastColumn || firstRow > lastRow) continue;

      // Reuse each cutter polygon in every intersected chunk to keep seams aligned.
      const tolerance = Number.isFinite(arcTolerance) ? Math.max(0.0125, arcTolerance) : 0.0125;
      const step = 2 * Math.acos(1 - Math.min(1, tolerance / radius));
      const segments = Math.max(12, Math.ceil(2 * Math.PI / step / 4) * 4);
      const points: number[] = [];
      if (x === endX && y === endY) {
        for (let i = 0; i < segments; i++) {
          const angle = i * 2 * Math.PI / segments;
          points.push(x + radius * Math.cos(angle), y + radius * Math.sin(angle));
        }
      } else {
        const heading = Math.atan2(endY - y, endX - x);
        const half = segments / 2;
        // The two semicircles are joined by the straight sides of the swept circle.
        for (let i = 0; i <= half; i++) {
          const angle = heading - Math.PI / 2 + i * Math.PI / half;
          points.push(endX + radius * Math.cos(angle), endY + radius * Math.sin(angle));
        }
        for (let i = 0; i <= half; i++) {
          const angle = heading + Math.PI / 2 + i * Math.PI / half;
          points.push(x + radius * Math.cos(angle), y + radius * Math.sin(angle));
        }
      }
      const ring = ringFromWorld(points);
      for (let row = firstRow; row <= lastRow; row++) {
        for (let column = firstColumn; column <= lastColumn; column++) {
          const chunk = this.solidChunk(column, row);
          if (!chunk?.remaining.length) continue;
          const chunkCuts = byChunk.get(chunk);
          if (chunkCuts) chunkCuts.push(ring);
          else byChunk.set(chunk, [ring]);
        }
      }
    }

    const updates: { chunk: Chunk; remaining: readonly Ring[] }[] = [];
    let differenceMs = 0;
    for (const [chunk, cuts] of byChunk) {
      const start = performance.now();
      const remaining = this.polygons.difference(chunk.remaining, cuts);
      differenceMs += performance.now() - start;
      if (remaining) updates.push({ chunk, remaining });
    }
    return this.commit(updates, false, differenceMs);
  }

  applyChunks(chunks: Iterable<SolidChunk>) {
    const updates = Array.from(chunks, ({ column, row, remaining }) => {
      const chunk = this.solidChunk(column, row);
      if (!chunk) throw Error('Неизвестный чанк грунта.');
      return { chunk, remaining };
    });
    return this.commit(updates, false, 0);
  }

  protected prepare(_updates: readonly { chunk: Chunk; remaining: readonly Ring[] }[]) {
    return { differenceMs: 0, triangulationMs: 0 };
  }

  private commit(updates: readonly { chunk: Chunk; remaining: readonly Ring[] }[], restored: boolean, cutMs: number) {
    if (!updates.length) return 0;
    const { differenceMs, triangulationMs } = this.prepare(updates);
    for (const { chunk, remaining } of updates) {
      chunk.remaining = remaining;
      if (remaining === chunk.initial) this.changed.delete(chunk);
      else this.changed.add(chunk);
    }
    const change = { chunks: updates.map(({ chunk }) => chunk), restored,
      differenceMs: differenceMs + cutMs, triangulationMs };
    for (const listener of this.listeners) listener(change);
    return updates.length;
  }

  dispose() {
    this.reset();
    this.listeners.clear();
  }

  reset() {
    this.commit(Array.from(this.changed, (chunk) => ({ chunk, remaining: chunk.initial })), true, 0);
  }
}
