import type * as Rapier from '@dimforge/rapier2d-compat';
import { unitsPerMeter } from './physics-units';
import { containsSolid, exposedEdges } from './terrain-boundary';
import type { Segment } from './terrain-boundary';
import { polygonScale } from './terrain-polygons';
import type { SolidChunk, TerrainChange, TerrainState } from './terrain-state';

const polygonUnitsPerMeter = polygonScale * unitsPerMeter;
const friction = 0.7;

interface Boundary {
  edges: Segment[];
  collider: Rapier.Collider;
}

function sameEdges(a: Segment[], b: Segment[]) {
  return a.length === b.length && a.every((edge, i) => edge.every((value, j) => value === b[i][j]));
}

function distanceSquared([ax, ay, bx, by]: Segment, x: number, y: number) {
  const dx = bx - ax, dy = by - ay;
  const t = Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
  return (x - ax - t * dx) ** 2 + (y - ay - t * dy) ** 2;
}

export class TerrainColliders {
  readonly boundaries = new Map<SolidChunk, Boundary>();

  constructor(private readonly api: typeof Rapier, private readonly world: Rapier.World,
    private readonly terrain: TerrainState) {}

  build() {
    for (const chunk of this.terrain.solidChunks()) this.updateBoundary(chunk);
  }

  update(change: TerrainChange, metrics?: { rebuilt: number }) {
    const affected = new Set(change.chunks);
    for (const { column, row } of change.chunks) {
      // A cut can reveal the neighboring side of a seam without changing its solid polygon.
      for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
        const neighbor = this.terrain.solidChunk(column + dx, row + dy);
        if (neighbor) affected.add(neighbor);
      }
    }
    for (const chunk of affected) {
      if (this.updateBoundary(chunk) && metrics) metrics.rebuilt++;
    }
  }

  private updateBoundary(chunk: SolidChunk) {
    const edges = exposedEdges(this.terrain, chunk);
    const previous = this.boundaries.get(chunk);
    if (previous && sameEdges(previous.edges, edges)) return false;

    if (edges.length) {
      const positions: number[] = [];
      const indices: number[] = [];
      const vertices = new Map<string, number>();
      function vertex(x: number, y: number) {
        const px = Math.fround(x / polygonUnitsPerMeter);
        const py = Math.fround(y / polygonUnitsPerMeter);
        const key = `${px},${py}`;
        const existing = vertices.get(key);
        if (existing !== undefined) return existing;
        const index = positions.length / 2;
        vertices.set(key, index);
        positions.push(px, py);
        return index;
      }
      for (const [ax, ay, bx, by] of edges) {
        const a = vertex(ax, ay), b = vertex(bx, by);
        // Clipper can preserve edges shorter than Rapier's Float32 resolution.
        if (a !== b) indices.push(a, b);
      }
      if (indices.length) {
        const collider = this.world.createCollider(this.api.ColliderDesc.polyline(
          new Float32Array(positions), new Uint32Array(indices), this.api.PolylineFlags.ORIENTED,
        ).setFriction(friction));
        this.boundaries.set(chunk, { edges, collider });
        if (previous) this.world.removeCollider(previous.collider, true);
        return true;
      }
    }
    this.boundaries.delete(chunk);
    if (previous) this.world.removeCollider(previous.collider, true);
    return previous !== undefined;
  }

  overlapsSolid(x: number, y: number, radius: number) {
    const size = this.terrain.chunkSize;
    for (let row = Math.floor((y - radius) / size); row <= Math.floor((y + radius) / size); row++) {
      for (let column = Math.floor((x - radius) / size); column <= Math.floor((x + radius) / size); column++) {
        const chunk = this.terrain.solidChunk(column, row);
        if (!chunk) continue;
        const px = x * polygonScale, py = y * polygonScale;
        if (containsSolid(chunk, px, py)) return true;
        const boundary = this.boundaries.get(chunk);
        if (boundary?.edges.some((edge) => distanceSquared(edge, px, py) <= (radius * polygonScale) ** 2)) {
          return true;
        }
      }
    }
    return false;
  }
}
