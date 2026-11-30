import type { DestructibleTerrain, SolidChunk } from './destructible-terrain';
import { polygonScale } from './terrain-polygons';

export type Segment = [ax: number, ay: number, bx: number, by: number];
type Interval = [start: number, end: number];

function visitEdges(chunk: SolidChunk, visit: (...segment: Segment) => void) {
  for (const ring of chunk.remaining) {
    for (let i = 0, previous = ring.length - 3; i < ring.length; previous = i, i += 3) {
      const ax = Number(ring[previous]), ay = Number(ring[previous + 1]);
      const bx = Number(ring[i]), by = Number(ring[i + 1]);
      if (ax !== bx || ay !== by) visit(ax, ay, bx, by);
    }
  }
}

export function exposedEdges(terrain: DestructibleTerrain, chunk: SolidChunk): Segment[] {
  const size = terrain.chunkSize * polygonScale;
  const left = chunk.column * size, right = left + size;
  const top = chunk.row * size, bottom = top + size;
  const covered = new Map<number, Interval[]>();

  function coverage(side: number, neighbor: SolidChunk | undefined, vertical: boolean, line: number) {
    const intervals: Interval[] = [];
    if (neighbor) visitEdges(neighbor, (ax, ay, bx, by) => {
      const [a, b, first, last] = vertical ? [ax, bx, ay, by] : [ay, by, ax, bx];
      if (a === line && b === line) intervals.push([Math.min(first, last), Math.max(first, last)]);
    });
    covered.set(side, intervals.sort((a, b) => a[0] - b[0]));
  }

  const { column, row } = chunk;
  coverage(0, terrain.solidChunk(column - 1, row), true, left);
  coverage(1, terrain.solidChunk(column + 1, row), true, right);
  coverage(2, terrain.solidChunk(column, row - 1), false, top);
  coverage(3, terrain.solidChunk(column, row + 1), false, bottom);

  const result: Segment[] = [];
  visitEdges(chunk, (ax, ay, bx, by) => {
    const side = ax === bx && ax === left ? 0 : ax === bx && ax === right ? 1
      : ay === by && ay === top ? 2 : ay === by && ay === bottom ? 3 : -1;
    if (side < 0) {
      result.push([ax, ay, bx, by]);
      return;
    }

    const vertical = side < 2;
    const a = vertical ? ay : ax;
    const b = vertical ? by : bx;
    const end = Math.max(a, b);
    let start = Math.min(a, b);
    const emit = (first: number, last: number) => {
      if (last <= first) return;
      if (a > b) [first, last] = [last, first];
      result.push(vertical ? [ax, first, ax, last] : [first, ay, last, ay]);
    };
    // Both sides contain solid on overlapping intervals. Only exposed pieces are physical.
    for (const [first, last] of covered.get(side)!) {
      if (last <= start) continue;
      if (first >= end) break;
      emit(start, first);
      start = Math.max(start, last);
      if (start >= end) return;
    }
    emit(start, end);
  });
  return result;
}

export function containsSolid(chunk: SolidChunk, x: number, y: number) {
  let inside = false;
  visitEdges(chunk, (ax, ay, bx, by) => {
    if ((ay > y) !== (by > y) && x < ax + (bx - ax) * (y - ay) / (by - ay)) inside = !inside;
  });
  return inside;
}
