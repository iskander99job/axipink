export interface WeaponLevel {
  weapon_key: string;
  level: number;
}

export type ArsenalPurchase = WeaponLevel & { extra_uses?: number };

export interface WeaponStock {
  weapon_key: string;
  base_uses: number;
  max_uses: number;
  extra_use_price_coins: number;
}

export interface ArsenalState {
  coins: number;
  xp?: number;
  weapons: (WeaponLevel & { price_coins: number; min_rank_id?: number; min_xp?: number })[];
  player_weapons: (WeaponLevel & { extra_uses?: number })[];
  weapon_stock?: WeaponStock[];
}

export type RequestArsenal = (purchase?: ArsenalPurchase, signal?: AbortSignal) => Promise<Response>;

export async function readArsenal(request: RequestArsenal, signal?: AbortSignal) {
  const response = await request(undefined, signal);
  if (!response.ok) throw Error();
  return await response.json() as ArsenalState;
}
