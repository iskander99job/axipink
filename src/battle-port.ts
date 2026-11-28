import type { BattleAction } from './battle/battle-manager';
import type { DamagePoint, DamageProfile } from './battle/damage-system';

export interface BattlePort {
  readonly canControl: boolean;
  readonly finished: boolean;
  command(action: BattleAction): boolean;
  fall(slot: number): void;
  explosion(id: string, position: DamagePoint, profile: DamageProfile): void;
  step(seconds: number, projectiles: number, moving: boolean): void;
}
