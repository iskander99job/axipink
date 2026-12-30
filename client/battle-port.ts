import type { CharacterCommand } from '../shared/game/character/character-controller';
import type { BattleAction } from '../shared/game/battle/battle-manager';
import type { DamagePoint, DamageProfile } from '../shared/game/battle/damage-system';

export interface BattlePort {
  readonly wind: number;
  readonly canAct: boolean;
  readonly finished: boolean;
  command(action: BattleAction): boolean;
  fall(slot: number): void;
  hit(slot: number, damage: number): void;
  explosion(id: string, position: DamagePoint, profile: DamageProfile): void;
  botInput?(seconds: number): CharacterCommand | undefined;
  step(seconds: number, projectiles: number, moving: boolean): void;
}
