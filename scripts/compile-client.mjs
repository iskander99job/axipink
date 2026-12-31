import { readdir, readFile } from 'node:fs/promises';
import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import { numbers } from './svg-paths.mjs';
import { compile, encode } from './svg-compiler.mjs';
import { compileMaps } from './compile-map.mjs';
import { discoverWeaponLevels, generateWeaponRegistry } from './weapon-levels.mjs';
import { clientDir, sharedDir, writeGenerated, writeManifest } from './generated.mjs';

await compileMaps({ client: true });

const charactersDir = new URL('../assets/characters/', import.meta.url);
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
    const parts = compile(svg, { partNames: rig.draw_order, tolerance: 0.18 });
    const meshes = parts.map(encode);
    const lengths = Buffer.alloc(meshes.length * 4);
    meshes.forEach((mesh, i) => lengths.writeUInt32LE(mesh.length, i * 4));
    const target = new URL(`characters/${fighter.name}/`, clientDir);
    const data = Buffer.concat([lengths, ...meshes]);
    await writeGenerated(new URL(`${skin.name}.bin`, target), data);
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
      await writeGenerated(new URL(`${skin.name}.svg`, target), new XMLSerializer().serializeToString(doc));
    }
    console.log(`${fighter.name}/${skin.name}: ${parts.length} vector parts, ${data.length} bytes`);
  }
}

const weaponLevels = await discoverWeaponLevels({ includeArt: true });
for (const { id, prefix, levelDir, config, svg } of weaponLevels) {
  const targetDir = new URL(`weapons/${prefix}/`, clientDir);
  for (const file of svg) {
    const art = file === 'weapon.svg' ? id : file.slice(0, -4);
    if (file !== 'weapon.svg' && art === id) throw Error(`${prefix}/${file}: конфликт имени модели`);
    try {
      const [layer] = compile(await readFile(new URL(file, levelDir), 'utf8'), { tolerance: 0.055 });
      if (file === 'weapon.svg' && config.visualHold === 'one-handed' &&
          JSON.stringify(config.assetViewBox) !== JSON.stringify(numbers(layer.viewBox))) {
        throw Error('assetViewBox does not match the weapon SVG');
      }
      await writeGenerated(new URL(`${art}.bin`, targetDir), encode(layer));
    } catch (error) {
      throw Error(`${prefix}/${file}: ${error.message}`, { cause: error });
    }
  }
}
await generateWeaponRegistry(weaponLevels);
await writeManifest(sharedDir);
await writeManifest(clientDir);
