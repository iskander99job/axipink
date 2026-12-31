import { DOMParser } from '@xmldom/xmldom';
import { identity, multiply, numbers, readTransform, shapeContours } from './svg-paths.mjs';
import { fillPolygon, intersect, polygonPaths, strokePolygon, triangulate, unionPaths } from './svg-polygons.mjs';
import { addTriangles, paint, reference } from './svg-paint.mjs';

export const mapTolerance = 0.0125; // Map units. Below a quarter of a physical pixel at zoom 10 and DPR 2.
const appearance = ['fill', 'fill-rule', 'stroke', 'stroke-width', 'stroke-linejoin', 'stroke-linecap'];
const shared = ['id', 'transform', 'clip-path', 'opacity', ...appearance];
const attributes = {
  svg: ['width', 'height', 'viewBox', 'preserveAspectRatio', 'version', 'overflow', ...shared],
  g: [...shared, 'data-part', 'data-pivot-x', 'data-pivot-y', 'data-grip-x', 'data-grip-y'],
  path: [...shared, 'd', 'clip-rule'],
  polygon: [...shared, 'points'],
  rect: [...shared, 'x', 'y', 'width', 'height', 'rx', 'ry'],
  ellipse: [...shared, 'cx', 'cy', 'rx', 'ry'],
  circle: [...shared, 'cx', 'cy', 'r'],
  defs: ['id'],
  clipPath: ['id', 'clipPathUnits'],
  linearGradient: ['id', 'gradientUnits', 'x1', 'y1', 'x2', 'y2'],
  radialGradient: ['id', 'gradientUnits', 'cx', 'cy', 'r'],
  stop: ['offset', 'stop-color', 'stop-opacity'],
  title: ['id'],
  desc: ['id'],
};
const children = (node) => Array.from(node.childNodes).filter((child) => child.nodeType === 1);

function validate(element, definitions) {
  const name = element.localName;
  if (element.namespaceURI !== 'http://www.w3.org/2000/svg' || !Object.hasOwn(attributes, name)) {
    throw Error(`Unsupported SVG element: ${name}`);
  }
  for (const attribute of Array.from(element.attributes)) {
    if (attribute.namespaceURI === 'http://www.w3.org/2000/xmlns/') continue;
    if (!attributes[name].includes(attribute.name)) throw Error(`Unsupported ${name} attribute: ${attribute.name}`);
  }
  const id = element.getAttribute('id');
  if (id) {
    if (definitions.has(id)) throw Error(`Duplicate SVG id: ${id}`);
    definitions.set(id, element);
  }
  for (const child of children(element)) validate(child, definitions);
}

export function compile(source, { collectSolid = false, mesh = true, partNames, tolerance = mapTolerance, worldClip } = {}) {
  const shapeTolerance = ([a, b, c, d]) =>
    tolerance / Math.max(1, Math.abs(a)+Math.abs(b)+Math.abs(c)+Math.abs(d));
  const root = new DOMParser().parseFromString(source, 'image/svg+xml').documentElement;
  const definitions = new Map();
  validate(root, definitions);
  const viewBox = root.getAttribute('viewBox');
  const [x, y, width, height] = numbers(viewBox);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isInteger(width) || !Number.isInteger(height) ||
    width <= 0 || height <= 0 || width !== Number(root.getAttribute('width')) || height !== Number(root.getAttribute('height'))) {
    throw Error('Expected matching integer SVG width, height and a valid viewBox');
  }
  const visible = root.getAttribute('overflow') === 'visible';
  const rect = (left, top, right, bottom) => left < right && top < bottom
    ? fillPolygon([{ points: [[left, top], [right, top], [right, bottom], [left, bottom]] }], identity, 'nonzero')
    : [];
  const viewport = worldClip
    ? rect(visible ? worldClip.left : Math.max(x, worldClip.left),
      visible ? worldClip.top : Math.max(y, worldClip.top),
      visible ? worldClip.right : Math.min(x + width, worldClip.right),
      visible ? worldClip.bottom : Math.min(y + height, worldClip.bottom))
    : visible ? undefined : rect(x, y, x + width, y + height);
  const clipped = (polygon, clip) => clip ? intersect(polygon, clip) : polygon;
  let batches = [];
  const solidPaths = [];
  const clipCache = new Map();

  function emit(polygon, brush) {
    if (collectSolid) {
      for (const path of polygonPaths(polygon)) solidPaths.push(path);
    }
    if (mesh) triangulate(polygon, (points, indices) => addTriangles(batches, brush, points, indices));
  }

  function draw(element, parentMatrix, inherited, parentClip) {
    const name = element.localName;
    if (['defs', 'title', 'desc'].includes(name)) return;
    const matrix = multiply(parentMatrix, readTransform(element.getAttribute('transform') || ''));
    const style = { ...inherited };
    for (const key of appearance) if (element.hasAttribute(key)) style[key] = element.getAttribute(key);
    const opacity = Number(element.getAttribute('opacity') || 1);
    let clip = parentClip;
    if (element.hasAttribute('clip-path')) {
      const definition = reference(element.getAttribute('clip-path'), definitions);
      const [path, ...extra] = children(definition);
      const units = definition.getAttribute('clipPathUnits') || 'userSpaceOnUse';
      if (definition.localName !== 'clipPath' || units !== 'userSpaceOnUse' || path?.localName !== 'path' || extra.length) {
        throw Error('Expected a one-path clipPath');
      }
      const key = `${definition.getAttribute('id')}/${matrix}`;
      if (!clipCache.has(key)) {
        const clipMatrix = multiply(matrix, readTransform(path.getAttribute('transform') || ''));
        clipCache.set(key, fillPolygon(shapeContours(path, shapeTolerance(clipMatrix)), clipMatrix,
          path.getAttribute('clip-rule') || 'nonzero'));
      }
      clip = parentClip ? intersect(parentClip, clipCache.get(key)) : clipCache.get(key);
    }

    if (name === 'g' || name === 'svg') {
      if (opacity !== 1) {
        const fill = style.fill ?? '#000';
        if (!fill.startsWith('#') || (style.stroke ?? 'none') !== 'none') {
          throw Error('Group opacity requires one shared solid fill');
        }
        // Union the silhouettes so overlaps receive the group opacity only once.
        const paths = children(element).flatMap((child) => {
          if (!['path', 'polygon', 'rect', 'circle', 'ellipse'].includes(child.localName) ||
              ['fill', 'stroke', 'opacity', 'clip-path', 'fill-rule'].some((key) => child.hasAttribute(key))) {
            throw Error('Group opacity requires shapes with a shared fill and fill rule');
          }
          const childMatrix = multiply(matrix, readTransform(child.getAttribute('transform') || ''));
          const contours = shapeContours(child, shapeTolerance(childMatrix));
          return polygonPaths(fillPolygon(contours, childMatrix, style['fill-rule'] ?? 'nonzero'));
        });
        emit(clipped(unionPaths(paths), clip), paint(fill, opacity, definitions, matrix, [], [width, height]));
        return;
      }
      for (const child of children(element)) draw(child, matrix, style, clip);
      return;
    }

    const error = shapeTolerance(matrix);
    const contours = shapeContours(element, error);
    const fill = style.fill ?? '#000';
    const stroke = style.stroke ?? 'none';
    if (opacity !== 1 && fill !== 'none' && stroke !== 'none') throw Error('Overlapping element opacity requires compositing');
    if (fill !== 'none') {
      const brush = paint(fill, opacity, definitions, matrix, contours, [width, height]);
      if (brush) {
        const rule = style['fill-rule'] || 'nonzero';
        if (rule !== 'evenodd' && rule !== 'nonzero') throw Error(`Unsupported fill rule: ${rule}`);
        const polygon = clipped(fillPolygon(contours, matrix, rule), clip);
        emit(polygon, brush);
      }
    }
    if (stroke !== 'none') {
      const cap = style['stroke-linecap'] ?? 'butt';
      const join = style['stroke-linejoin'] ?? 'miter';
      if (!['round', 'butt'].includes(cap) || !['round', 'miter'].includes(join)) {
        throw Error('Expected round or miter stroke joins and round or butt caps');
      }
      const polygon = clipped(strokePolygon(contours, matrix, Number(style['stroke-width'] ?? 1), error, cap, join), clip);
      const brush = paint(stroke, opacity, definitions, matrix, contours, [width, height]);
      if (brush) emit(polygon, brush);
    }
  }
  const result = () => ({ width, height, viewBox, solidPaths, batches: batches.filter(({ indices }) => indices.length) });
  if (!partNames) {
    draw(root, identity, {}, viewport);
    return [result()];
  }
  const parts = children(root).filter((element) => !['defs', 'title', 'desc'].includes(element.localName));
  if (parts.length !== partNames.length || parts.some((element, i) =>
    element.localName !== 'g' || element.getAttribute('data-part') !== partNames[i])) {
    throw Error('SVG part order differs from the rig');
  }
  const style = Object.fromEntries(appearance.filter((key) => root.hasAttribute(key))
    .map((key) => [key, root.getAttribute(key)]));
  const matrix = readTransform(root.getAttribute('transform') || '');
  return parts.map((part) => {
    batches = [];
    draw(part, matrix, style, viewport);
    return result();
  });
}

// Reserve the all-ones index for WebGL2 primitive restart.
const vertexLimit = 65_535;

function* chunks16(batch) {
  if (batch.vertices.length / 8 <= vertexLimit) {
    yield batch;
    return;
  }
  let vertices = [], indices = [];
  const remap = new Map();
  for (let i = 0; i < batch.indices.length; i += 3) {
    if (remap.size > vertexLimit-3) {
      yield { radial: batch.radial, vertices, indices };
      vertices = [];
      indices = [];
      remap.clear();
    }
    for (let j = i; j < i+3; j++) {
      const source = batch.indices[j];
      if (!remap.has(source)) {
        remap.set(source, remap.size);
        vertices.push(...batch.vertices.slice(source*8, source*8+8));
      }
      indices.push(remap.get(source));
    }
  }
  if (indices.length) yield { radial: batch.radial, vertices, indices };
}

// Little-endian. Each batch stores counts, optional gradient uniforms, XY,
// paint attributes and 16-bit indices padded to a word boundary.
export function encode({ width, height, batches }, { scale = 1, offsetX = 0, offsetY = 0 } = {}) {
  const packed = batches.flatMap((batch) => [...chunks16(batch)]);
  const header = Buffer.alloc(12);
  [width, height, packed.length].forEach((value, i) => header.writeUInt32LE(value, i*4));
  const chunks = [header];
  for (const { radial, vertices, indices } of packed) {
    const count = vertices.length / 8;
    const vertexOffset = radial ? 76 : 12;
    const paintOffset = vertexOffset + count*8;
    const indexOffset = paintOffset + count*(radial ? 8 : 4);
    const data = Buffer.alloc(indexOffset + Math.ceil(indices.length/2)*4);
    [count, indices.length, Number(Boolean(radial))].forEach((value, i) => data.writeUInt32LE(value, i*4));
    radial?.forEach((value, i) => data.writeFloatLE(value, 12+i*4));
    for (let i = 0; i < count; i++) {
      data.writeFloatLE(vertices[i*8] * scale + offsetX, vertexOffset+i*8);
      data.writeFloatLE(vertices[i*8+1] * scale + offsetY, vertexOffset+i*8+4);
      if (radial) {
        data.writeFloatLE(vertices[i*8+2], paintOffset+i*8);
        data.writeFloatLE(vertices[i*8+3], paintOffset+i*8+4);
      } else {
        for (let c = 0; c < 4; c++) data[paintOffset+i*4+c] = Math.round(vertices[i*8+4+c]*255);
      }
    }
    indices.forEach((value, i) => data.writeUInt16LE(value, indexOffset+i*2));
    chunks.push(data);
  }
  return Buffer.concat(chunks);
}
