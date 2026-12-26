import { decodeVectorLayer, validateVectorLayer } from './map-mesh';
import { loadBattleAsset } from './battle-asset-cache';
import { weaponConfigs, type WeaponConfig } from './weapon-config';

const urls = import.meta.glob<string>('./generated/weapons/*/level*/*.bin', { eager: true, query: '?url', import: 'default' });

export async function loadWeaponArt(signal: AbortSignal, configs: readonly WeaponConfig[] = Object.values(weaponConfigs).flat()) {
  signal.throwIfAborted();
  const held = new Set(configs.map(weapon => weapon.held.art));
  const names = new Set([...held, ...configs.flatMap(({ projectile }) => projectile.mode === 'hitscan' ? [] : [projectile.art])]);
  const assets = new Map(await Promise.all([...names].map(async (name) => {
    const url = urls[`./generated/weapons/${name}.bin`];
    if (!url) throw Error(`Отсутствует векторный ресурс ${name}`);
    const data = await loadBattleAsset(url, signal, `Ресурс ${name} недоступен`, validateVectorLayer);
    return [name, data] as const;
  })));
  signal.throwIfAborted();
  const meshes = new Map<string, ReturnType<typeof decodeVectorLayer>>();
  return {
    instantiate(name: string) {
      let mesh = meshes.get(name);
      if (!mesh) {
        const buffer = assets.get(name);
        if (!buffer) throw Error(`Отсутствует векторный ресурс ${name}`);
        mesh = decodeVectorLayer(buffer, 0, held.has(name));
        meshes.set(name, mesh);
        assets.delete(name);
      }
      return { node: mesh.instantiate(name), width: mesh.width };
    },
    dispose() {
      for (const mesh of meshes.values()) mesh.dispose();
      meshes.clear();
      assets.clear();
    },
  };
}
export type WeaponArt = Awaited<ReturnType<typeof loadWeaponArt>>;
