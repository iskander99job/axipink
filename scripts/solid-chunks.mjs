import { identity } from './svg-paths.mjs';
import { fillPolygon, intersect, unionPaths, worldRings } from './svg-polygons.mjs';

const chunkSize = 128;

export function compileSolidChunks(paths, width, height) {
  const solid = unionPaths(paths);
  const columns = Math.ceil(width / chunkSize);
  const rows = Math.ceil(height / chunkSize);
  const chunks = [];
  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++) {
      const x = column * chunkSize;
      const y = row * chunkSize;
      const right = Math.min(width, x + chunkSize);
      const bottom = Math.min(height, y + chunkSize);
      const bounds = fillPolygon([{ points: [[x, y], [right, y], [right, bottom], [x, bottom]] }], identity, 'nonzero');
      const rings = worldRings(intersect(solid, bounds));
      if (rings.length) chunks.push({ column, row, rings });
    }
  }
  return { width, height, chunkSize, chunks };
}
