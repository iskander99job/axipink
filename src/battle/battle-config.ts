export interface BattleConfig {
  participants: readonly { name: string; maxHp?: number }[];
  firstPlayerSlot?: number;
  maxHp: number;
  turnSeconds: number;
  retreatSeconds: number;
  settleQuietSeconds: number;
  settleLimitSeconds: number;
  victory: 'last-survivor';
}

export const duelConfig: BattleConfig = {
  participants: [{ name: 'Игрок 1' }, { name: 'Игрок 2' }],
  maxHp: 100,
  turnSeconds: 30,
  retreatSeconds: 3,
  settleQuietSeconds: 0.35,
  settleLimitSeconds: 4.5,
  victory: 'last-survivor',
};
