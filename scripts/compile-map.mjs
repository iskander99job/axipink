import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { DOMParser } from '@xmldom/xmldom';
import { identity, multiply, numbers, readTransform, shapeContours } from './svg-paths.mjs';
import { fillPolygon, intersect, polygonPaths, strokePolygon, triangulate } from './svg-polygons.mjs';
import { addTriangles, paint, reference } from './svg-paint.mjs';
import { compileSolidChunks } from './solid-chunks.mjs';

const assetDir = new URL('../src/assets/house-of-cards/', import.meta.url);
const outputDir = new URL('../src/generated/', import.meta.url);
const tolerance = 0.0125; // Map units. Below a quarter of a physical pixel at zoom 10 and DPR 2.
const appearance = ['fill', 'fill-rule', 'stroke', 'stroke-width', 'stroke-linejoin', 'stroke-linecap'];
const shared = ['id', 'transform', 'clip-path', 'opacity', ...appearance];
const attributes = {
  svg: ['width', 'height', 'viewBox', 'preserveAspectRatio', 'version', ...shared],
  g: shared,
  path: [...shared, 'd', 'clip-rule'],
  rect: [...shared, 'x', 'y', 'width', 'height'],
  ellipse: [...shared, 'cx', 'cy', 'rx', 'ry'],
  defs: ['id'],
  clipPath: ['id'],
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

function shapeTolerance([a, b, c, d]) {
  return tolerance / Math.max(1, Math.abs(a)+Math.abs(b)+Math.abs(c)+Math.abs(d));
}

function compile(source, collectSolid) {
  const root = new DOMParser().parseFromString(source, 'image/svg+xml').documentElement;
  const definitions = new Map();
  validate(root, definitions);
  const [x, y, width, height] = numbers(root.getAttribute('viewBox'));
  if (x !== 0 || y !== 0 || !Number.isInteger(width) || !Number.isInteger(height) ||
    width <= 0 || height <= 0 || width !== Number(root.getAttribute('width')) || height !== Number(root.getAttribute('height'))) {
    throw Error('Expected matching integer SVG width, height and zero-origin viewBox');
  }
  const viewport = fillPolygon([{ points: [[0, 0], [width, 0], [width, height], [0, height]] }], identity, 'nonzero');
  const batches = [];
  const solidPaths = [];
  const clipCache = new Map();

  function emit(polygon, brush) {
    if (collectSolid) {
      for (const path of polygonPaths(polygon)) solidPaths.push(path);
    }
    triangulate(polygon, (points, indices) => addTriangles(batches, brush, points, indices));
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
      if (definition.localName !== 'clipPath' || path?.localName !== 'path' || extra.length) {
        throw Error('Expected a one-path clipPath');
      }
      const key = `${definition.getAttribute('id')}/${matrix}`;
      if (!clipCache.has(key)) {
        const clipMatrix = multiply(matrix, readTransform(path.getAttribute('transform') || ''));
        clipCache.set(key, fillPolygon(shapeContours(path, shapeTolerance(clipMatrix)), clipMatrix,
          path.getAttribute('clip-rule') || 'nonzero'));
      }
      clip = intersect(parentClip, clipCache.get(key));
    }

    if (name === 'g' || name === 'svg') {
      if (opacity !== 1) throw Error('Group opacity requires compositing');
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
        const polygon = intersect(fillPolygon(contours, matrix, rule), clip);
        emit(polygon, brush);
      }
    }
    if (stroke !== 'none') {
      if (style['stroke-linecap'] !== 'round' || style['stroke-linejoin'] !== 'round' || stroke.startsWith('url(')) {
        throw Error('Expected a solid stroke with round joins and caps');
      }
      const polygon = intersect(strokePolygon(contours, matrix, Number(style['stroke-width'] ?? 1), error), clip);
      const brush = paint(stroke, opacity, definitions, matrix, contours, [width, height]);
      emit(polygon, brush);
    }
  }
  draw(root, identity, {}, viewport);
  return { width, height, solidPaths, batches: batches.filter(({ indices }) => indices.length) };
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
function encode({ width, height, batches }) {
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
      data.writeFloatLE(vertices[i*8], vertexOffset+i*8);
      data.writeFloatLE(vertices[i*8+1], vertexOffset+i*8+4);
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

await mkdir(outputDir, { recursive: true });
for (const name of ['background', 'terrain']) {
  try {
    const layer = compile(await readFile(new URL(`${name}.svg`, assetDir), 'utf8'), name === 'terrain');
    if (name === 'terrain') {
      const solid = compileSolidChunks(layer.solidPaths, layer.width, layer.height);
      await writeFile(new URL('terrain-solid.json', outputDir), JSON.stringify(solid));
      console.log(`House of Cards terrain: ${solid.chunks.length} solid chunks`);
    }
    const bytes = encode(layer);
    await writeFile(new URL(`${name}.bin`, outputDir), bytes);
    console.log(`House of Cards ${name}: ${bytes.readUInt32LE(8)} mesh batches, ${bytes.length} bytes`);
  } catch (cause) {
    throw Error(`Failed to compile House of Cards ${name}.svg`, { cause });
  }
}
