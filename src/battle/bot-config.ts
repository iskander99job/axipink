export interface BotConfig {
  delay: readonly [number, number];
  walkSeconds: number;
  approachDistance: number;
  relocationLimit: number;
  aimDegreesPerSecond: number;
  angleError: number;
  powerError: number;
  shotAngles: readonly number[];
  trajectorySegments: number;
  actionLimit: number;
  search?: BotSearchConfig;
  tacticalAngles: number;
  retreat: 'simple' | 'direct' | 'ballistic';
}

export const easyBot: BotConfig = {
  delay: [0.55, 1.25],
  walkSeconds: 0.65,
  approachDistance: 420,
  relocationLimit: 2,
  aimDegreesPerSecond: 55,
  angleError: 4,
  powerError: 0.1,
  shotAngles: [12, 20, 28, 36, 44, 52, 60, 68, 76, 4, -8, -20, -32],
  trajectorySegments: 24,
  actionLimit: 7,
  tacticalAngles: 3,
  retreat: 'simple',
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
    actionLimit: 12,
    tacticalAngles: 5,
    retreat: 'direct',
    relocationLimit: 3,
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
    actionLimit: 18,
    tacticalAngles: 7,
    retreat: 'ballistic',
    relocationLimit: 4,
    search: {
      minDamage: 8, stayScore: 45, movementCost: 8, blastMargin: 12,
      aimOffsets: [0, -25, 25], moves: ['walk', 'jump', 'backflip'], knockbackBonus: 46,
    },
  },
};
