import { readdir, readFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import { identity, multiply, numbers, readTransform, shapeContours } from './svg-paths.mjs';
import { fillPolygon, intersect, polygonPaths, strokePolygon, transformPaths, triangulate, unionPaths } from './svg-polygons.mjs';
import { addTriangles, paint, reference } from './svg-paint.mjs';
import { discoverWeaponLevels, generateWeaponRegistry } from './weapon-levels.mjs';
import { compileSolidChunks } from './solid-chunks.mjs';

const mapsDir = new URL('../client/assets/maps/', import.meta.url);
const outputDir = new URL('../client/generated/', import.meta.url);
const mapTolerance = 0.0125; // Map units. Below a quarter of a physical pixel at zoom 10 and DPR 2.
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

function compile(source, collectSolid, partNames, tolerance = mapTolerance, worldClip) {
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
function encode({ width, height, batches }, { scale = 1, offsetX = 0, offsetY = 0 } = {}) {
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

const mapIds = new Set((await readdir(mapsDir, { withFileTypes: true }))
  .filter((entry) => entry.isDirectory()).map((entry) => entry.name));
for (const id of mapIds) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) throw Error(`Invalid map ID: ${id}`);
  const assetDir = new URL(`${id}/`, mapsDir);
  const targetDir = new URL(`maps/${id}/`, outputDir);
  const map = JSON.parse(await readFile(new URL('map_config.json', assetDir), 'utf8'));
  const { worldWidth, worldHeight, svgWidth, svgHeight } = map;
  const { scale, offsetX, offsetY } = map.terrainTransform;
  if (![worldWidth, worldHeight, svgWidth, svgHeight].every((n) => Number.isSafeInteger(n) && n > 0) ||
      !Number.isFinite(scale) || scale <= 0 || !Number.isFinite(offsetX) || !Number.isFinite(offsetY)) {
    throw Error(`Invalid dimensions or terrain transform for map ${id}`);
  }
  if (map.waterY !== undefined && (!Number.isFinite(map.waterY) || map.waterY < 0 || map.waterY >= worldHeight)) {
    throw Error(`Invalid water level for map ${id}`);
  }
  if (map.spawnCoordinateSpace !== 'world' || map.spawnAnchor !== 'feet' ||
      !map.spawnPoints.every(({ x, y }) => Number.isFinite(x) && x > 0 && x < worldWidth &&
        Number.isFinite(y) && y > 0 && y < worldHeight) ||
      !map.spawnPoints.some(({ x }) => x < worldWidth / 2) ||
      !map.spawnPoints.some(({ x }) => x > worldWidth / 2)) {
    throw Error(`Expected world-space foot spawn points on both sides of map ${id}`);
  }
  const worldScale = Math.min(worldWidth / svgWidth, worldHeight / svgHeight);
  const transform = { scale: scale * worldScale, offsetX, offsetY };
  // Clip shifted terrain in SVG space before building either mesh or collision polygons.
  const terrainClip = {
    left: -offsetX / transform.scale, top: -offsetY / transform.scale,
    right: (worldWidth - offsetX) / transform.scale, bottom: (worldHeight - offsetY) / transform.scale,
  };
  await mkdir(targetDir, { recursive: true });
  for (const name of ['background', 'terrain']) {
    try {
      const isTerrain = name === 'terrain';
      const source = await readFile(new URL(`${name}.svg`, assetDir), 'utf8');
      const [layer] = compile(source, isTerrain, undefined, mapTolerance / (isTerrain ? transform.scale : 1),
        isTerrain ? terrainClip : undefined);
      if (layer.width !== svgWidth || layer.height !== svgHeight || layer.viewBox !== map.viewBox) {
        throw Error('SVG canvas differs from map_config.json');
      }
      if (isTerrain) {
        const paths = transformPaths(layer.solidPaths, transform.scale, transform.offsetX, transform.offsetY);
        const solid = compileSolidChunks(paths, worldWidth, worldHeight);
        await writeFile(new URL('terrain-solid.json', targetDir), JSON.stringify(solid));
        layer.width = worldWidth;
        layer.height = worldHeight;
        console.log(`${id} terrain: ${solid.chunks.length} solid chunks`);
      }
      const bytes = encode(layer, isTerrain ? transform : undefined);
      await writeFile(new URL(`${name}.bin`, targetDir), bytes);
      console.log(`${id} ${name}: ${bytes.readUInt32LE(8)} mesh batches, ${bytes.length} bytes`);
    } catch (cause) {
      throw Error(`Failed to compile ${id}/${name}.svg`, { cause });
    }
  }
}

const generatedMapsDir = new URL('maps/', outputDir);
await mkdir(generatedMapsDir, { recursive: true });
for (const entry of await readdir(generatedMapsDir, { withFileTypes: true })) {
  if (entry.isDirectory() && !mapIds.has(entry.name)) {
    await rm(new URL(`${encodeURIComponent(entry.name)}/`, generatedMapsDir), { recursive: true, force: true });
  }
}

const charactersDir = new URL('../client/assets/characters/', import.meta.url);
for (const fighter of await readdir(charactersDir, { withFileTypes: true })) {
  if (!fighter.isDirectory()) continue;
  const fighterDir = new URL(`${fighter.name}/`, charactersDir);
  const rig = JSON.parse(await readFile(new URL('battle/rig.json', fighterDir), 'utf8'));
  const entries = await readdir(fighterDir, { withFileTypes: true });
  const showcaseCss = entries.some(({ name }) => name === 'showcase.css')
    ? await readFile(new URL('showcase.css', fighterDir), 'utf8')
    : undefined;
  for (const skin of entries) {
    if (!skin.isDirectory() || !/^level[1-9]\d*$/.test(skin.name)) continue;
    const source = new URL(`${skin.name}/${fighter.name}.svg`, fighterDir);
    const svg = await readFile(source, 'utf8');
    const parts = compile(svg, false, rig.draw_order, 0.18);
    const meshes = parts.map(encode);
    const lengths = Buffer.alloc(meshes.length * 4);
    meshes.forEach((mesh, i) => lengths.writeUInt32LE(mesh.length, i * 4));
    const target = new URL(`characters/${fighter.name}/`, outputDir);
    await mkdir(target, { recursive: true });
    const data = Buffer.concat([lengths, ...meshes]);
    await writeFile(new URL(`${skin.name}.bin`, target), data);
    if (showcaseCss) {
      const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
      const root = doc.documentElement;
      const style = doc.createElementNS(root.namespaceURI, 'style');
      style.appendChild(doc.createTextNode(showcaseCss));
      root.insertBefore(style, root.firstChild);
      for (const part of Array.from(root.childNodes)) {
        if (part.nodeType !== 1 || !['arm_far', 'arm_near'].includes(part.getAttribute('data-part'))) continue;
        const wrapper = doc.createElementNS(root.namespaceURI, 'g');
        wrapper.setAttribute('class', 'breathing-arm');
        root.replaceChild(wrapper, part);
        wrapper.appendChild(part);
      }
      await writeFile(new URL(`${skin.name}.svg`, target), new XMLSerializer().serializeToString(doc));
    }
    console.log(`${fighter.name}/${skin.name}: ${parts.length} vector parts, ${data.length} bytes`);
  }
}

const weaponLevels = await discoverWeaponLevels();
for (const { id, prefix, levelDir, config, svg } of weaponLevels) {
  const targetDir = new URL(`weapons/${prefix}/`, outputDir);
  await mkdir(targetDir, { recursive: true });
  for (const file of svg) {
    const art = file === 'weapon.svg' ? id : file.slice(0, -4);
    if (file !== 'weapon.svg' && art === id) throw Error(`${prefix}/${file}: конфликт имени модели`);
    try {
      const [layer] = compile(await readFile(new URL(file, levelDir), 'utf8'), false, undefined, 0.055);
      if (file === 'weapon.svg' && config.visualHold === 'one-handed' &&
          JSON.stringify(config.assetViewBox) !== JSON.stringify(numbers(layer.viewBox))) {
        throw Error('assetViewBox does not match the weapon SVG');
      }
      await writeFile(new URL(`${art}.bin`, targetDir), encode(layer));
    } catch (error) {
      throw Error(`${prefix}/${file}: ${error.message}`, { cause: error });
    }
  }
}
await generateWeaponRegistry(weaponLevels);
