import type { fighters, fighterSkins } from '../schema';

export const fightersSeed: (typeof fighters.$inferInsert)[] = [
  { fighterKey: 'bear', name: 'Гризли', priceCoins: 0, minRankId: 1 },
];

export const fighterSkinsSeed: (typeof fighterSkins.$inferInsert)[] = [
  { fighterKey: 'bear', number: 1, name: 'Бурый', priceCoins: 0, minRankId: 1 },
  { fighterKey: 'bear', number: 2, name: 'Северный', priceCoins: 1500, minRankId: 2 },
  { fighterKey: 'bear', number: 3, name: 'Лесной дух', priceCoins: 3500, minRankId: 3 },
  { fighterKey: 'bear', number: 4, name: 'Демон', priceCoins: 6000, minRankId: 4 },
];
