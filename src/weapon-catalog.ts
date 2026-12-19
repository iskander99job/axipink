import { weaponLevels } from './generated/weapon-levels';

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
export const weaponNames: Readonly<Record<string, string>> = Object.fromEntries(
  [...catalog].map(([id, levels]) => [id, levels.values().next().value!.displayName]),
);
