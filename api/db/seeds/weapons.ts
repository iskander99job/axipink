import type { weapons, weaponLevels } from '../schema';

export const weaponsSeed: (typeof weapons.$inferInsert)[] = [
  { weaponKey: 'bazooka', baseUses: null, maxUses: null, extraUsePriceCoins: null },
  { weaponKey: 'grenade', baseUses: null, maxUses: null, extraUsePriceCoins: null },
  { weaponKey: 'teleport_grenade', baseUses: 1, maxUses: 5, extraUsePriceCoins: 1500 },
  { weaponKey: 'shotgun', baseUses: null, maxUses: null, extraUsePriceCoins: null },
  { weaponKey: 'uzi', baseUses: null, maxUses: null, extraUsePriceCoins: null },
];

export const weaponLevelsSeed: (typeof weaponLevels.$inferInsert)[] = [
  { weaponKey: 'bazooka', level: 1, priceCoins: 0, minRankId: 1 },
  { weaponKey: 'bazooka', level: 2, priceCoins: 900, minRankId: 2 },
  { weaponKey: 'bazooka', level: 3, priceCoins: 2200, minRankId: 4 },
  { weaponKey: 'grenade', level: 1, priceCoins: 600, minRankId: 1 },
  { weaponKey: 'grenade', level: 2, priceCoins: 1300, minRankId: 3 },
  { weaponKey: 'grenade', level: 3, priceCoins: 2550, minRankId: 5 },
  { weaponKey: 'teleport_grenade', level: 1, priceCoins: 1700, minRankId: 3 },
  { weaponKey: 'shotgun', level: 1, priceCoins: 750, minRankId: 2 },
  { weaponKey: 'shotgun', level: 2, priceCoins: 1600, minRankId: 4 },
  { weaponKey: 'shotgun', level: 3, priceCoins: 2950, minRankId: 6 },
  { weaponKey: 'uzi', level: 1, priceCoins: 1100, minRankId: 3 },
  { weaponKey: 'uzi', level: 2, priceCoins: 2200, minRankId: 5 },
  { weaponKey: 'uzi', level: 3, priceCoins: 3300, minRankId: 6 },
];
