export const duelInviteCodePattern = /^duel_[0-9a-f]{32}$/;
export const duelIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const invalidDuelInvite = 'Приглашение больше не действительно';

export class DuelAlreadyOpenError extends Error {
  constructor() {
    super('Вы уже участвуете в этом поединке в другом окне или на другом устройстве.');
  }
}

export const duelConfig = {
  rewards: {
    winner: { xp: 30, coins: 300 },
    loser: { xp: 10, coins: 100 },
    draw: { xp: 15, coins: 150 },
    surrender: { xp: 0, coins: 0 },
  },
  reconnectSeconds: 30,
  liveTurnSeconds: 30,
  unstartedDuelTimeoutHours: 24,
} as const;

export interface DuelReward { xp: number; coins: number }

export const interruptedDuel = 'technical_interruption';
export const interruptedDuelMessage = 'Поединок прерван по техническим причинам.';

export type DuelResult =
  | { kind?: never; winnerSlot: number | null; rewards?: readonly DuelReward[] }
  | { kind: typeof interruptedDuel; winnerSlot: null };

export function rewardText(reward: DuelReward) {
  return [reward.xp && `+${reward.xp} XP`, reward.coins && `+${reward.coins} монет`].filter(Boolean).join(' · ');
}
