export interface BattleConfig {
  participants: readonly { name: string }[];
  maxHp: number;
  turnSeconds: number;
  settleQuietSeconds: number;
  settleLimitSeconds: number;
  victory: 'last-survivor';
}

export const duelConfig: BattleConfig = {
  participants: [{ name: 'Игрок 1' }, { name: 'Игрок 2' }],
  maxHp: 100,
  turnSeconds: 30,
  settleQuietSeconds: 0.35,
  settleLimitSeconds: 4.5,
  victory: 'last-survivor',
};
