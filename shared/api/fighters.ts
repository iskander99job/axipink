import type { FighterSelection } from '../game/fighters/fighter-selection';

export type { FighterSelection };

export interface FighterOffer {
  name: string;
  price_coins: number;
  min_rank_id: number;
  min_xp: number;
}

export interface FightersState {
  coins: number;
  xp: number;
  selected: FighterSelection;
  fighters: (FighterOffer & {
    fighter_key: string;
    selected_skin: number | null;
    skins: (FighterOffer & { number: number; owned: boolean })[];
  })[];
}

export type FighterAction = FighterSelection & { action: 'purchase' | 'select' };
