import type { DuelReward } from '../network/duel-config';
import type { BotDifficulty } from './bot-config';

export const missionRewards = {
  easy: { xp: 5, coins: 5 },
  medium: { xp: 10, coins: 10 },
  hard: { xp: 15, coins: 15 },
} as const satisfies Record<BotDifficulty, DuelReward>;

export type MissionOutcome = 'win' | 'loss' | 'draw';
export type SubmitMissionOutcome = (outcome: MissionOutcome) => Promise<DuelReward | undefined>;
