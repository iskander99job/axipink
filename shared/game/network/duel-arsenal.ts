import type { WeaponLevels } from '../weapons/weapon-types';

export interface DuelArsenal {
  loadouts: readonly [WeaponLevels, WeaponLevels];
  teleportStock: readonly [number, number];
}
