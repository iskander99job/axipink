import svgPath from 'svg-path-parser';

const numberPattern = /[-+]?(?:\d*\.\d+|\d+\.?\d*)(?:e[-+]?\d+)?/gi;
export const numbers = (value) => [...value.matchAll(numberPattern)].map(([number]) => Number(number));
export const identity = [1, 0, 0, 1, 0, 0];

export function multiply([a, b, c, d, e, f], [g, h, i, j, k, l]) {
  return [a*g+c*h, b*g+d*h, a*i+c*j, b*i+d*j, a*k+c*l+e, b*k+d*l+f];
}

export function transform([a, b, c, d, e, f], [x, y]) {
  return [a*x+c*y+e, b*x+d*y+f];
}

export function readTransform(value) {
  let result = identity;
  const pattern = /(\w+)\s*\(([^)]*)\)/g;
  if (value.replace(pattern, '').replace(/[\s,]/g, '')) throw Error(`Invalid transform: ${value}`);
  for (const [, name, args] of value.matchAll(pattern)) {
    const values = numbers(args);
    const [x, y, z = 0] = values;
    let matrix;
    switch (name) {
      case 'matrix': matrix = values; break;
      case 'translate': matrix = [1, 0, 0, 1, x, y ?? 0]; break;
      case 'scale': matrix = [x, 0, 0, y ?? x, 0, 0]; break;
      case 'rotate': {
        const angle = x * Math.PI / 180;
        const cos = Math.cos(angle);
        const sin = Math.sin(angle);
        const cx = y ?? 0;
        matrix = [cos, sin, -sin, cos, cx*(1-cos)+z*sin, z*(1-cos)-cx*sin];
        break;
      }
      default: throw Error(`Unsupported transform: ${name}`);
    }
    if (matrix.length !== 6 || !matrix.every(Number.isFinite)) throw Error(`Invalid transform: ${value}`);
    result = multiply(result, matrix);
  }
  return result;
}

const midpoint = ([x, y], [u, v]) => [(x+u)/2, (y+v)/2];

function distanceToSegment([x, y], [ax, ay], [bx, by]) {
  const dx = bx - ax;
  const dy = by - ay;
  const length2 = dx*dx + dy*dy;
  const t = length2 ? Math.max(0, Math.min(1, ((x-ax)*dx+(y-ay)*dy)/length2)) : 0;
  return Math.hypot(x-ax-t*dx, y-ay-t*dy);
}

function flatten(points, output, tolerance, depth = 0) {
  const first = points[0];
  const end = points.at(-1);
  if (points.slice(1, -1).every((point) => distanceToSegment(point, first, end) <= tolerance)) {
    output.push(end);
    return;
  }
  if (depth >= 24) throw Error('Curve exceeded subdivision limit');
  const left = [first];
  const right = [end];
  while (points.length > 1) {
    points = points.slice(1).map((point, i) => midpoint(points[i], point));
    left.push(points[0]);
    right.push(points.at(-1));
  }
  flatten(left, output, tolerance, depth+1);
  flatten(right.reverse(), output, tolerance, depth+1);
}

function flattenArc({ x0, y0, x, y, rx, ry, xAxisRotation, largeArc, sweep }, output, tolerance) {
  if (x0 === x && y0 === y) return;
  if (!rx || !ry) {
    output.push([x, y]);
    return;
  }

  // SVG endpoint-to-center conversion in the ellipse's local axes.
  const rotation = xAxisRotation * Math.PI / 180;
  const cos = Math.cos(rotation);
  const sin = Math.sin(rotation);
  const dx = (x0 - x) / 2;
  const dy = (y0 - y) / 2;
  const localX = cos * dx + sin * dy;
  const localY = -sin * dx + cos * dy;
  const radiusScale = Math.max(1, Math.hypot(localX / rx, localY / ry));
  rx = Math.abs(rx) * radiusScale;
  ry = Math.abs(ry) * radiusScale;
  const u = localX / rx;
  const v = localY / ry;
  const length = u*u + v*v;
  const factor = (largeArc === sweep ? -1 : 1) * Math.sqrt(Math.max(0, 1 / length - 1));
  const cx = factor * v;
  const cy = -factor * u;
  const start = Math.atan2(v - cy, u - cx);
  const end = Math.atan2(-v - cy, -u - cx);
  let span = end - start;
  if (sweep && span < 0) span += 2 * Math.PI;
  if (!sweep && span > 0) span -= 2 * Math.PI;

  const step = 2 * Math.acos(1 - Math.min(1, tolerance / Math.max(rx, ry)));
  const segments = Math.ceil(Math.abs(span) / step);
  for (let i = 1; i < segments; i++) {
    const angle = start + span * i / segments;
    const px = rx * (cx + Math.cos(angle));
    const py = ry * (cy + Math.sin(angle));
    output.push([(x0 + x) / 2 + cos*px - sin*py, (y0 + y) / 2 + sin*px + cos*py]);
  }
  output.push([x, y]);
}

function pathContours(data, tolerance) {
  const contours = [];
  let contour;
  let quadraticControl;
  for (const command of svgPath.makeAbsolute(svgPath(data))) {
    const { code, x, y, x0, y0, x1, y1, x2, y2 } = command;
    const start = [x0, y0];
    const end = [x, y];
    const reflected = quadraticControl ? [2*x0-quadraticControl[0], 2*y0-quadraticControl[1]] : start;
    quadraticControl = undefined;
    if (code === 'M' || contour?.closed) {
      contour = { points: [code === 'M' ? end : start], closed: false };
      contours.push(contour);
    }
    switch (code) {
      case 'M': break;
      case 'L': case 'H': case 'V': contour.points.push(end); break;
      case 'Q':
      case 'T':
        quadraticControl = code === 'Q' ? [x1, y1] : reflected;
        flatten([start, quadraticControl, end], contour.points, tolerance);
        break;
      case 'C': flatten([start, [x1, y1], [x2, y2], end], contour.points, tolerance); break;
      case 'A': flattenArc(command, contour.points, tolerance); break;
      case 'Z': contour.closed = true; break;
      default: throw Error(`Unsupported path command: ${code}`);
    }
  }
  return contours;
}

export function shapeContours(element, tolerance) {
  const num = (name) => Number(element.getAttribute(name) || 0);
  switch (element.localName) {
    case 'path': return pathContours(element.getAttribute('d'), tolerance);
    case 'polygon': {
      const coordinates = numbers(element.getAttribute('points'));
      if (coordinates.length < 6 || coordinates.length % 2) throw Error('Invalid polygon points');
      const points = [];
      for (let i = 0; i < coordinates.length; i += 2) points.push(coordinates.slice(i, i + 2));
      return [{ points, closed: true }];
    }
    case 'rect': {
      const x = num('x');
      const y = num('y');
      const w = num('width');
      const h = num('height');
      const rx = Math.min(w / 2, num('rx') || num('ry'));
      const ry = Math.min(h / 2, num('ry') || num('rx'));
      if (rx > 0 && ry > 0) {
        const step = 2 * Math.acos(1 - Math.min(1, tolerance / Math.max(rx, ry)));
        const segments = Math.max(3, Math.ceil(Math.PI / 2 / step));
        const centers = [[x+w-rx,y+ry], [x+w-rx,y+h-ry], [x+rx,y+h-ry], [x+rx,y+ry]];
        const points = centers.flatMap(([cx, cy], corner) => Array.from({ length: segments + 1 }, (_, i) => {
          const angle = (corner - 1 + i / segments) * Math.PI / 2;
          return [cx + rx*Math.cos(angle), cy + ry*Math.sin(angle)];
        }));
        return [{ points, closed: true }];
      }
      return [{ points: [[x, y], [x+w, y], [x+w, y+h], [x, y+h]], closed: true }];
    }
    case 'circle':
    case 'ellipse': {
      const rx = num(element.localName === 'circle' ? 'r' : 'rx');
      const ry = num(element.localName === 'circle' ? 'r' : 'ry');
      const cx = num('cx');
      const cy = num('cy');
      const step = 2 * Math.acos(1 - Math.min(1, tolerance / Math.max(rx, ry)));
      const count = Math.max(12, Math.ceil(2*Math.PI / step / 4) * 4);
      return [{ closed: true, points: Array.from({ length: count }, (_, i) => {
        const angle = 2 * Math.PI * i / count;
        return [cx + rx*Math.cos(angle), cy + ry*Math.sin(angle)];
      }) }];
    }
    default: throw Error(`Unsupported shape: ${element.localName}`);
  }
}
