export const playerConfig: Readonly<{
  xp: number;
  coins: number;
  fighterKey: string;
  skin: number;
  weapons: readonly Readonly<{ weaponKey: string; level: number }>[];
}> = {
  xp: 0,
  coins: 0,
  fighterKey: 'bear',
  skin: 1,
  weapons: [{ weaponKey: 'bazooka', level: 1 }],
};
