export interface BotConfig {
  delay: readonly [number, number];
  aimDegreesPerSecond: number;
  angleError: number;
  powerError: number;
  shotAngles: readonly number[];
  trajectorySegments: number;
  search: BotSearchConfig;
  retreat: 'simple' | 'direct' | 'ballistic';
}

export const easyBot: BotConfig = {
  delay: [0.55, 1.25],
  aimDegreesPerSecond: 55,
  angleError: 4,
  powerError: 0.1,
  shotAngles: [12, 20, 28, 36, 44, 52, 60, 68, 76, 4, -8, -20, -32],
  trajectorySegments: 24,
  retreat: 'simple',
  search: {
    minDamage: 17.5, stayScore: 33, movementCost: 7, blastMargin: 5,
    aimOffsets: [0], moves: ['walk'], knockbackBonus: 0,
  },
};

export interface BotSearchConfig {
  minDamage: number;
  stayScore: number;
  movementCost: number;
  blastMargin: number;
  aimOffsets: readonly number[];
  moves: readonly ('walk' | 'jump' | 'backflip')[];
  knockbackBonus: number;
}

export type BotDifficulty = 'easy' | 'medium' | 'hard';

export const botProfiles: Readonly<Record<BotDifficulty, BotConfig>> = {
  easy: easyBot,
  medium: {
    ...easyBot,
    angleError: 2.4,
    powerError: 0.055,
    shotAngles: Array.from({ length: 23 }, (_, i) => 78 - i * 5),
    trajectorySegments: 28,
    retreat: 'direct',
    search: {
      minDamage: 10, stayScore: 33, movementCost: 7, blastMargin: 5,
      aimOffsets: [0, -18], moves: ['walk', 'jump'], knockbackBonus: 0,
    },
  },
  hard: {
    ...easyBot,
    delay: [0.4, 0.9],
    aimDegreesPerSecond: 65,
    angleError: 0.9,
    powerError: 0.022,
    shotAngles: Array.from({ length: 39 }, (_, i) => 82 - i * 3),
    trajectorySegments: 34,
    retreat: 'ballistic',
    search: {
      minDamage: 8, stayScore: 45, movementCost: 8, blastMargin: 12,
      aimOffsets: [0, -25, 25], moves: ['walk', 'jump', 'backflip'], knockbackBonus: 46,
    },
  },
};
