import type { SolidChunk, TerrainState } from '../terrain-state';
import type { TerrainChunk, TerrainHash, TerrainUpdate } from './protocol';

export function encodeChunk({ column, row, remaining }: SolidChunk): TerrainChunk {
  return { column, row, rings: remaining.map((ring) => {
    const xy: number[] = [];
    for (let i = 0; i < ring.length; i += 3) xy.push(Number(ring[i]), Number(ring[i + 1]));
    return xy;
  }) };
}

function decodeRing(xy: readonly number[]) {
  const ring = new BigInt64Array(xy.length / 2 * 3);
  for (let i = 0, j = 0; i < xy.length; i += 2, j += 3) {
    ring[j] = BigInt(xy[i]);
    ring[j + 1] = BigInt(xy[i + 1]);
  }
  return ring;
}

// Keep winding (it distinguishes solids from holes), normalize ring start and ordering.
function canonicalRing(xy: readonly number[]) {
  const points: [number, number][] = [];
  for (let i = 0; i < xy.length; i += 2) {
    const previous = points.at(-1);
    if (!previous || previous[0] !== xy[i] || previous[1] !== xy[i + 1]) points.push([xy[i], xy[i + 1]]);
  }
  const last = points.at(-1);
  if (last && points.length > 1 && last[0] === points[0][0] && last[1] === points[0][1]) points.pop();
  let start = 0;
  for (let i = 1; i < points.length; i++) {
    for (let offset = 0; offset < points.length; offset++) {
      const a = points[(i + offset) % points.length], b = points[(start + offset) % points.length];
      const order = a[0] - b[0] || a[1] - b[1];
      if (!order) continue;
      if (order < 0) start = i;
      break;
    }
  }
  return JSON.stringify([...points.slice(start), ...points.slice(0, start)]);
}

export function terrainHash(terrain: TerrainState): TerrainHash {
  const chunks = Array.from(terrain.solidChunks(), encodeChunk)
    .sort((a, b) => a.row - b.row || a.column - b.column);
  const normalized = JSON.stringify([terrain.columns, terrain.rows, terrain.chunkSize,
    chunks.map(({ row, column, rings }) => [row, column, rings.map(canonicalRing).sort()])]);
  let hash = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i++) hash = Math.imul(hash ^ normalized.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function sameGeometry(a: readonly BigInt64Array[], b: readonly BigInt64Array[]) {
  return a.length === b.length && a.every((ring, i) =>
    ring.length === b[i].length && ring.every((point, j) => point === b[i][j]));
}

export interface TerrainUpdateMetrics {
  changed: number;
  rebuilt: number;
  decodeMs: number;
  hashMs: number;
  geometryMs: number;
  colliderMs: number;
}

export function applyTerrainUpdate(terrain: TerrainState, update: TerrainUpdate, metrics?: TerrainUpdateMetrics) {
  const decodeAt = metrics ? performance.now() : 0;
  const chunks: SolidChunk[] = [];
  for (const { column, row, rings } of update.chunks) {
    const chunk = terrain.solidChunk(column, row);
    if (!chunk) throw Error('Несовместимая карта.');
    const decoded = rings.map(decodeRing);
    if (!sameGeometry(chunk.remaining, decoded)) {
      chunks.push({ column, row, remaining: sameGeometry(chunk.initial, decoded) ? chunk.initial : decoded });
    }
  }
  if (metrics) {
    metrics.decodeMs = performance.now() - decodeAt;
    metrics.changed = chunks.length;
  }
  terrain.applyChunks(chunks);
  const hashAt = metrics ? performance.now() : 0;
  const hash = terrainHash(terrain);
  if (metrics) metrics.hashMs = performance.now() - hashAt;
  return hash;
}
