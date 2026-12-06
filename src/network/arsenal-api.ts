export interface WeaponLevel {
  weapon_key: string;
  level: number;
}

export interface ArsenalState {
  coins: number;
  weapons: (WeaponLevel & { price_coins: number })[];
  player_weapons: WeaponLevel[];
}
