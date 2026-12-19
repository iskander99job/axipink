import { decodeVectorLayer } from './map-mesh';
import { weaponConfigs } from './weapon-config';

const urls = import.meta.glob<string>('./generated/weapons/{bazooka,grenade,teleport_grenade}/level*/*.bin', { eager: true, query: '?url', import: 'default' });

export async function loadWeaponArt() {
  const configs = Object.values(weaponConfigs).flat();
  const held = new Set(configs.map(weapon => weapon.held.art));
  const names = new Set([...held, ...configs.map(weapon => weapon.projectile.art)]);
  const assets = new Map(await Promise.all([...names].map(async (name) => {
    const url = urls[`./generated/weapons/${name}.bin`];
    if (!url) throw Error(`Отсутствует векторный ресурс ${name}`);
    const response = await fetch(url);
    if (!response.ok) throw Error(`Ресурс ${name} недоступен: HTTP ${response.status}`);
    return [name, await response.arrayBuffer()] as const;
  })));
  const meshes = new Map([...assets].map(([name, buffer]) => [name, decodeVectorLayer(buffer, 0, held.has(name))] as const));
  return {
    instantiate(name: string) {
      const mesh = meshes.get(name) ?? meshes.get(`bazooka/level1/${name}`);
      if (!mesh) throw Error(`Отсутствует векторный ресурс ${name}`);
      return { node: mesh.instantiate(name), width: mesh.width };
    },
    dispose() {
      for (const mesh of meshes.values()) mesh.dispose();
    },
  };
}
export type WeaponArt = Awaited<ReturnType<typeof loadWeaponArt>>;
