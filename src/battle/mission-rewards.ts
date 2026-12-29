import type { DuelReward } from '../network/duel-config';
import type { BotDifficulty } from './bot-config';

export const missionRewards = {
  easy: { xp: 10, coins: 100 },
  medium: { xp: 15, coins: 150 },
  hard: { xp: 20, coins: 200 },
} as const satisfies Record<BotDifficulty, DuelReward>;

export type ClaimMissionReward = () => Promise<DuelReward | undefined>;
