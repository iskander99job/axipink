import type { CharacterCommand } from '../character/character-controller';
import type { BattleAction } from './battle-manager';
import type { DamagePoint, DamageProfile } from './damage-system';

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
