export const duelConfig = {
  rewards: {
    winner: { xp: 20, coins: 20 },
    loser: { xp: 5, coins: 0 },
  },
  reconnectSeconds: 30,
  liveTurnSeconds: 30,
  unstartedDuelTimeoutHours: 24,
} as const;

export interface DuelReward { xp: number; coins: number }

export function rewardText(reward: DuelReward) {
  return [reward.xp && `+${reward.xp} XP`, reward.coins && `+${reward.coins} монет`].filter(Boolean).join(' · ');
}
