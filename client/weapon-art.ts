import { decodeVectorLayer, validateVectorLayer } from './map-mesh';
import { loadBattleAsset } from './battle-asset-cache';
import { weaponConfigs, type WeaponConfig } from '../shared/game/weapons/weapon-config';

const urls = import.meta.glob<string>('../generated/client/weapons/*/level*/*.bin', { eager: true, query: '?url', import: 'default' });
const catalog = Object.values(weaponConfigs).flat();
const held = new Set(catalog.map(weapon => weapon.held.art));

export function createWeaponArt(signal: AbortSignal) {
  const assets = new Map<string, ArrayBuffer>();
  const pending = new Map<string, Promise<void>>();
  const meshes = new Map<string, ReturnType<typeof decodeVectorLayer>>();
  let disposed = false;

  async function fetchArt(name: string) {
    const url = urls[`../generated/client/weapons/${name}.bin`];
    if (!url) throw Error(`Отсутствует векторный ресурс ${name}`);
    const data = await loadBattleAsset(url, signal, `Ресурс ${name} недоступен`, validateVectorLayer);
    signal.throwIfAborted();
    if (!disposed) assets.set(name, data);
  }

  return {
    async prepare(configs: readonly WeaponConfig[]) {
      signal.throwIfAborted();
      const names = new Set(configs.flatMap(({ held, projectile }) =>
        projectile.mode === 'hitscan' ? [held.art] : [held.art, projectile.art]));
      await Promise.all([...names].map(name => {
        if (assets.has(name) || meshes.has(name)) return;
        let job = pending.get(name);
        if (!job) {
          job = fetchArt(name).finally(() => pending.delete(name));
          pending.set(name, job);
        }
        return job;
      }));
      signal.throwIfAborted();
    },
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
      disposed = true;
      for (const mesh of meshes.values()) mesh.dispose();
      meshes.clear();
      assets.clear();
      pending.clear();
    },
  };
}

export async function loadWeaponArt(signal: AbortSignal, configs: readonly WeaponConfig[] = catalog) {
  const art = createWeaponArt(signal);
  try {
    await art.prepare(configs);
    return art;
  } catch (error) {
    art.dispose();
    throw error;
  }
}

export type WeaponArt = ReturnType<typeof createWeaponArt>;
