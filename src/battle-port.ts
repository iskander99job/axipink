import type { CharacterCommand } from './character-controller';
import type { BattleAction } from './battle/battle-manager';
import type { DamagePoint, DamageProfile } from './battle/damage-system';

export interface BattlePort {
  readonly wind: number;
  readonly canAct: boolean;
  readonly finished: boolean;
  command(action: BattleAction): boolean;
  fall(slot: number): void;
  directHit(slot: number, amount: number): void;
  explosion(id: string, position: DamagePoint, profile: DamageProfile, directSlot?: number): void;
  botInput?(seconds: number): CharacterCommand | undefined;
  step(seconds: number, projectiles: number, moving: boolean): void;
}
