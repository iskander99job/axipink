import type { WeaponId, WeaponLevels } from './weapon-types';

export interface BattleInventoryItem {
  weapon_key: string;
  level: number;
  extra_uses?: number;
  base_uses?: number | null;
  max_uses?: number | null;
}

type HasWeaponLevel = (id: WeaponId, level: number) => boolean;

export function isBattleWeapon(id: unknown): id is WeaponId {
  return id === 'bazooka' || id === 'grenade' || id === 'teleport_grenade' || id === 'shotgun' || id === 'uzi';
}

export class UnsupportedWeaponLevelError extends Error {
  constructor(id: string, level: number) {
    super(`Уровень оружия недоступен: ${id}/level${level}`);
  }
}

export function ownedWeapons(items: readonly BattleInventoryItem[], hasWeaponLevel?: HasWeaponLevel): WeaponLevels {
  const levels: Partial<Record<WeaponId, number>> = { bazooka: 1 };
  for (const { weapon_key, level } of items) {
    if (!isBattleWeapon(weapon_key)) continue;
    if (hasWeaponLevel && !hasWeaponLevel(weapon_key, level)) throw new UnsupportedWeaponLevelError(weapon_key, level);
    levels[weapon_key] = level;
  }
  return levels;
}

export function teleportUses(items: readonly BattleInventoryItem[], hasWeaponLevel?: HasWeaponLevel) {
  const item = items.find(({ weapon_key, level }) =>
    weapon_key === 'teleport_grenade' && (!hasWeaponLevel || hasWeaponLevel(weapon_key, level)));
  if (!item || item.base_uses == null || item.max_uses == null) return 0;
  return Math.min(item.max_uses, item.base_uses + (item.extra_uses ?? 0));
}
