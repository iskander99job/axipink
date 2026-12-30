import type { FighterSelection } from '../fighters/fighter-selection';

export interface DuelProfile {
  readonly name: string;
  readonly xp?: number;
  readonly avatarUrl?: string;
  readonly appearance?: FighterSelection;
}
