import type { MainModule, Path64, Paths64, PolyPath64 } from 'clipper2-wasm/dist/clipper2z';
import wasmUrl from 'clipper2-wasm/dist/es/clipper2z.wasm?url';
import earcut from 'earcut';

export const polygonScale = 100_000;
export type Ring = BigInt64Array;

export function ringFromWorld(coordinates: number[]): Ring {
  // The Z-enabled Clipper binding stores x, y, z triples.
  const ring = new BigInt64Array(coordinates.length / 2 * 3);
  for (let i = 0, j = 0; i < coordinates.length; i += 2, j += 3) {
    ring[j] = BigInt(Math.round(coordinates[i] * polygonScale));
    ring[j + 1] = BigInt(Math.round(coordinates[i + 1] * polygonScale));
  }
  return ring;
}

export async function loadClipper() {
  const { default: createClipper } = await import('clipper2-wasm/dist/es/clipper2z.js');
  return new TerrainPolygons(await createClipper({ locateFile: () => wasmUrl }));
}

export class TerrainPolygons {
  constructor(private readonly clipper: MainModule) {}

  difference(current: readonly Ring[], crater: Ring) {
    const subject = this.paths(current);
    try {
      const clip = this.paths([crater]);
      try {
        const next = this.clipper.Difference64(subject, clip, this.clipper.FillRule.NonZero);
        try {
          if (this.clipper.AreaPaths64(subject) - this.clipper.AreaPaths64(next) < 0.5) return;
          const rings: Ring[] = [];
          for (let i = 0; i < next.size(); i++) {
            rings.push(this.readPath(next.get(i), (path) => path.view().slice()));
          }
          return rings;
        } finally {
          next.delete();
        }
      } finally {
        clip.delete();
      }
    } finally {
      subject.delete();
    }
  }

  removedMesh(initial: readonly Ring[], remaining: readonly Ring[]) {
    const subject = this.paths(initial);
    try {
      const clip = this.paths(remaining);
      try {
        const removed = new this.clipper.PolyPath64();
        try {
          const differenceStart = performance.now();
          this.clipper.BooleanOpOut64(this.clipper.ClipType.Difference,
            this.clipper.FillRule.NonZero, subject, clip, removed);
          const differenceMs = performance.now() - differenceStart;
          const triangulationStart = performance.now();
          const mesh = this.triangulate(removed);
          return { ...mesh, differenceMs, triangulationMs: performance.now() - triangulationStart };
        } finally {
          removed.delete();
        }
      } finally {
        clip.delete();
      }
    } finally {
      subject.delete();
    }
  }

  private paths(rings: readonly Ring[]): Paths64 {
    const paths = new this.clipper.Paths64();
    try {
      for (const ring of rings) {
        const path = new this.clipper.Path64();
        try {
          path.assign(ring);
          paths.push_back(path);
        } finally {
          path.delete();
        }
      }
      return paths;
    } catch (error) {
      paths.delete();
      throw error;
    }
  }

  private readPath<T>(path: Path64, read: (path: Path64) => T): T {
    try {
      return read(path);
    } finally {
      path.delete();
    }
  }

  private triangulate(tree: PolyPath64) {
    const positions: number[] = [];
    const indices: number[] = [];
    const append = (node: PolyPath64) => this.readPath(node.polygon(), (path) => {
      const values = path.view();
      for (let i = 0; i < values.length; i += 3) {
        positions.push(Number(values[i]) / polygonScale, Number(values[i + 1]) / polygonScale);
      }
    });

    function visit(parent: PolyPath64) {
      for (let i = 0; i < parent.count(); i++) {
        // Child pointers are owned by the tree.
        const outer = parent.child(i);
        const start = positions.length / 2;
        const holes: number[] = [];
        append(outer);
        for (let j = 0; j < outer.count(); j++) {
          holes.push(positions.length / 2 - start);
          append(outer.child(j));
        }
        for (const index of earcut(positions.slice(start * 2), holes)) indices.push(start + index);
        for (let j = 0; j < outer.count(); j++) visit(outer.child(j));
      }
    }

    visit(tree);
    return { positions, indices };
  }
}
