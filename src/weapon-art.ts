import { decodeVectorLayer } from './map-mesh';
import { defaultWeapon, weaponRegistry } from './weapon-config';

const urls = import.meta.glob<string>('./generated/weapon-*.bin', { eager: true, query: '?url', import: 'default' });

export async function loadWeaponArt() {
  const names = new Set<string>();
  for (const [, weapon] of weaponRegistry.entries()) {
    names.add(weapon.held.art);
    if (weapon.held.rotor) names.add(weapon.held.rotor.art);
    if (weapon.projectile) names.add(weapon.projectile.art);
    if (weapon.fragments) names.add(weapon.fragments.projectile.art);
  }
  const assets = new Map(await Promise.all([...names].map(async (name) => {
    const url = urls[`./generated/weapon-${name}.bin`];
    if (!url) throw Error(`Отсутствует векторный ресурс ${name}`);
    const response = await fetch(url);
    if (!response.ok) throw Error(`Ресурс ${name} недоступен: HTTP ${response.status}`);
    return [name, await response.arrayBuffer()] as const;
  })));
  const meshes = new Map([...assets].map(([name, buffer]) => [name, decodeVectorLayer(buffer, 0, name === weaponRegistry.get(defaultWeapon)?.held.art)] as const));
  return {
    instantiate(name: string) {
      const mesh = meshes.get(name)!;
      return { node: mesh.instantiate(name), width: mesh.width };
    },
    dispose() {
      for (const mesh of meshes.values()) mesh.dispose();
    },
  };
}
export type WeaponArt = Awaited<ReturnType<typeof loadWeaponArt>>;
