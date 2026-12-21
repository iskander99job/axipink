function rgba(value, alpha) {
  let hex = value.slice(1);
  if (/^#[\da-f]{3}$/i.test(value)) hex = [...hex].map((n) => n+n).join('');
  else if (!/^#[\da-f]{6}$/i.test(value)) throw Error(`Unsupported color: ${value}`);
  return [0, 2, 4].map((i) => parseInt(hex.slice(i, i+2), 16)/255).concat(alpha);
}

const lerp = (a, b, t) => a + (b-a)*t;
const fraction = (value) => value.endsWith('%') ? Number(value.slice(0, -1))/100 : Number(value);

export function reference(value, definitions) {
  const match = /^url\(#([^()]+)\)$/.exec(value);
  const element = match && definitions.get(match[1]);
  if (!element) throw Error(`Unknown SVG reference: ${value}`);
  return element;
}

function localPoint([a, b, c, d, e, f], [x, y]) {
  const determinant = a*d - b*c;
  return [(d*(x-e)-c*(y-f))/determinant, (a*(y-f)-b*(x-e))/determinant];
}

export function paint(value, alpha, definitions, matrix, contours, viewport) {
  if (!value.startsWith('url(')) return { color: rgba(value, alpha) };
  const gradient = reference(value, definitions);
  const radial = gradient.localName === 'radialGradient';
  if (!radial && gradient.localName !== 'linearGradient') throw Error('Expected a gradient');
  const units = gradient.getAttribute('gradientUnits') || 'objectBoundingBox';
  if (units !== 'objectBoundingBox' && units !== 'userSpaceOnUse') throw Error(`Unsupported gradient units: ${units}`);
  const local = units === 'objectBoundingBox';
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const { points } of contours) for (const [x, y] of points) {
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  }
  if (local && (minX === maxX || minY === maxY)) return undefined;

  const coord = (name, fallback, axis) => {
    const raw = gradient.getAttribute(name) || fallback;
    return fraction(raw) * (!local && raw.endsWith('%') ? viewport[axis] : 1);
  };
  const stops = [];
  for (const stop of gradient.childNodes) {
    if (stop.nodeType !== 1) continue;
    if (stop.localName !== 'stop') throw Error(`Unsupported gradient child: ${stop.localName}`);
    const offset = Math.min(1, Math.max(stops.at(-1)?.offset ?? 0, fraction(stop.getAttribute('offset') ?? '0')));
    if (radial && offset === stops.at(-1)?.offset) throw Error('Repeated radial gradient stop offset unsupported');
    stops.push({ offset, color: rgba(stop.getAttribute('stop-color'), alpha * Number(stop.getAttribute('stop-opacity') || 1)) });
  }
  if (!stops.length) return undefined;
  if (stops.length === 1) return { color: stops[0].color };
  const gradientPoint = (point) => {
    const [x, y] = localPoint(matrix, point);
    return local ? [(x-minX)/(maxX-minX), (y-minY)/(maxY-minY)] : [x, y];
  };

  if (radial) {
    if (!local || stops.length !== 3) throw Error('Expected a three-stop objectBoundingBox radial gradient');
    const cx = coord('cx', '50%', 0), cy = coord('cy', '50%', 1), radius = coord('r', '50%', 0);
    if (radius <= 0) return { color: stops.at(-1).color };
    return {
      radial: stops.flatMap(({ color }) => color).concat(stops.map(({ offset }) => offset), 0),
      coordinate(point) {
        const [x, y] = gradientPoint(point);
        return [(x-cx)/radius, (y-cy)/radius];
      },
    };
  }

  const x1 = coord('x1', '0%', 0), y1 = coord('y1', '0%', 1);
  const dx = coord('x2', '100%', 0)-x1, dy = coord('y2', '0%', 1)-y1;
  const length = dx*dx + dy*dy;
  if (!length) return { color: stops.at(-1).color };
  return {
    stops,
    parameter(point) {
      const [x, y] = gradientPoint(point);
      return ((x-x1)*dx + (y-y1)*dy) / length;
    },
  };
}

function split(polygon, offset) {
  const low = [], high = [];
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i];
    const b = polygon[(i+1) % polygon.length];
    if (a[2] <= offset) low.push(a);
    if (a[2] >= offset) high.push(a);
    if ((a[2] < offset && b[2] > offset) || (a[2] > offset && b[2] < offset)) {
      const t = (offset-a[2])/(b[2]-a[2]);
      const point = [lerp(a[0], b[0], t), lerp(a[1], b[1], t), offset];
      low.push(point);
      high.push(point);
    }
  }
  return [low, high];
}

export function addTriangles(layer, style, points, indices) {
  const current = layer.at(-1);
  const radial = style.radial;
  if (!current || current.radial || radial) layer.push({ radial, vertices: [], indices: [] });
  const batch = layer.at(-1);
  const start = batch.vertices.length / 8;
  if (!style.stops) {
    for (const point of points) {
      batch.vertices.push(...point, ...(style.coordinate?.(point) ?? [0, 0]), ...(style.color ?? [0, 0, 0, 0]));
    }
    for (const index of indices) batch.indices.push(start + index);
    return;
  }

  const stops = style.stops;
  const positions = points.map((point) => [...point, style.parameter(point)]);
  const vertices = new Map();
  function vertex([x, y, t], first, second) {
    // Joining shared edges also removes duplicate vertices introduced by gradient splits.
    x = Math.fround(x);
    y = Math.fround(y);
    const factor = first.offset === second.offset ? 0
      : Math.max(0, Math.min(1, (t-first.offset)/(second.offset-first.offset)));
    const color = first.color.map((value, i) => lerp(value, second.color[i], factor));
    // The two sides of a hard stop can share a position but need different colors.
    const key = `${x},${y},${color.map((channel) => Math.round(channel * 255)).join(',')}`;
    const previous = vertices.get(key);
    if (previous !== undefined) return previous;
    const index = batch.vertices.length / 8;
    vertices.set(key, index);
    batch.vertices.push(x, y, 0, 0, ...color);
    return index;
  }

  function fan(polygon, first, second) {
    if (polygon.length < 3) return;
    const ids = polygon.map((point) => vertex(point, first, second));
    for (let j = 2; j < ids.length; j++) {
      if (ids[0] !== ids[j-1] && ids[0] !== ids[j] && ids[j-1] !== ids[j]) {
        batch.indices.push(ids[0], ids[j-1], ids[j]);
      }
    }
  }

  for (let i = 0; i < indices.length; i += 3) {
    let polygon = [positions[indices[i]], positions[indices[i+1]], positions[indices[i+2]]];
    let first = stops[0];
    for (const next of stops) {
      if (polygon.length < 3) break;
      const max = Math.max(...polygon.map((point) => point[2]));
      if (max <= next.offset) {
        fan(polygon, first, next);
        polygon = [];
        break;
      }
      if (polygon.some((point) => point[2] < next.offset)) {
        const [low, high] = split(polygon, next.offset);
        fan(low, first, next);
        polygon = high;
      }
      first = next;
    }
    fan(polygon, first, first);
  }
}
