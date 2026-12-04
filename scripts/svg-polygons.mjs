import ClipperLib from 'clipper-lib';
import earcut from 'earcut';
import { transform } from './svg-paths.mjs';

const { Clipper, ClipperOffset, PolyTree, ClipType, PolyType, PolyFillType, EndType, JoinType } = ClipperLib;
const precision = 100_000;
const nonzero = PolyFillType.pftNonZero;
const toInt = ([x, y]) => ({ X: Math.round(x * precision), Y: Math.round(y * precision) });
const toPoint = ({ X, Y }) => [X/precision, Y/precision];

function boolean(subject, operation, rule, clip = []) {
  const engine = new Clipper();
  engine.StrictlySimple = true;
  engine.AddPaths(subject, PolyType.ptSubject, true);
  engine.AddPaths(clip, PolyType.ptClip, true);
  const result = new PolyTree();
  engine.Execute(operation, result, rule, nonzero);
  return result;
}

export function fillPolygon(contours, matrix, rule) {
  const paths = contours.map(({ points }) => points.map((point) => toInt(transform(matrix, point))));
  return boolean(paths, ClipType.ctUnion, rule === 'evenodd' ? PolyFillType.pftEvenOdd : nonzero);
}

export function strokePolygon(contours, matrix, width, tolerance, cap = 'round', join = 'round') {
  const offset = new ClipperOffset(2, tolerance * precision);
  for (const { points, closed } of contours) {
    offset.AddPath(points.map(toInt), join === 'round' ? JoinType.jtRound : JoinType.jtMiter, closed ? EndType.etClosedLine : cap === 'butt' ? EndType.etOpenButt : EndType.etOpenRound);
  }
  const paths = [];
  offset.Execute(paths, width * precision / 2);
  const worldPaths = paths.map((path) => path.map((point) => toInt(transform(matrix, toPoint(point)))));
  return boolean(worldPaths, ClipType.ctUnion, nonzero);
}

export function intersect(subject, clip) {
  return boolean(Clipper.PolyTreeToPaths(subject), ClipType.ctIntersection, nonzero, Clipper.PolyTreeToPaths(clip));
}

export function triangulate(tree, emit) {
  function polygon(node) {
    const points = node.Contour().map(toPoint);
    const holes = [];
    for (const child of node.Childs()) {
      holes.push(points.length);
      for (const point of child.Contour()) points.push(toPoint(point));
    }
    const indices = earcut(points.flat(), holes);
    if (indices.length) emit(points, indices);
    for (const hole of node.Childs()) for (const island of hole.Childs()) polygon(island);
  }
  for (const node of tree.Childs()) polygon(node);
}

export function polygonPaths(polygon) {
  return Clipper.PolyTreeToPaths(polygon);
}

export function transformPaths(paths, scale, offsetX, offsetY) {
  return paths.map((path) => path.map((point) => {
    const [x, y] = toPoint(point);
    return toInt([x * scale + offsetX, y * scale + offsetY]);
  }));
}

export function unionPaths(paths) {
  return boolean(paths, ClipType.ctUnion, nonzero);
}

export function worldRings(polygon) {
  return polygonPaths(polygon).map((path) => path.flatMap(toPoint));
}
