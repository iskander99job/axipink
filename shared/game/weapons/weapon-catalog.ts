import type { DuelArsenal } from '../network/duel-arsenal';
import { weaponLevels } from '../../../generated/shared/weapon-levels';

export interface CatalogWeaponLevel {
  displayName: string;
  level: number;
  arsenalUi?: { y: number };
  props: Record<string, { name: string; value: number | boolean; hiddenInShop?: boolean }>;
}

const catalog = new Map<string, ReadonlyMap<number, CatalogWeaponLevel>>(
  Object.entries(weaponLevels).map(([id, entries]) =>
    [id, new Map<number, CatalogWeaponLevel>(entries.map(({ config }) => [config.level, config]))]),
);

export function catalogLevels(id: string) { return catalog.get(id); }
export function hasWeaponLevel(id: string, level: number) { return catalogLevels(id)?.has(level) ?? false; }

export function supportedArsenal(arsenal: DuelArsenal) {
  return Array.isArray(arsenal?.loadouts) && arsenal.loadouts.length === 2 &&
    arsenal.loadouts.every(levels => levels && Object.entries(levels).every(([id, level]) => hasWeaponLevel(id, level))) &&
    Array.isArray(arsenal.teleportStock) && arsenal.teleportStock.length === 2 &&
    arsenal.teleportStock.every(stock => Number.isSafeInteger(stock) && stock >= 0);
}

export const weaponNames: Readonly<Record<string, string>> = Object.fromEntries(
  [...catalog].map(([id, levels]) => [id, levels.values().next().value!.displayName]),
);
