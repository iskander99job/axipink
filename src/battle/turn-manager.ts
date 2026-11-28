import type { BattleConfig } from './battle-config';

export type TurnPhase = 'BATTLE_START' | 'TURN_START' | 'PLAYER_CONTROL' | 'ATTACK' |
  'PROJECTILE_FLIGHT' | 'PHYSICS_SETTLING' | 'TURN_END' | 'BATTLE_END';

export class TurnManager {
  phase: TurnPhase = 'BATTLE_START';
  playerId?: string;
  remaining: number;
  private settleElapsed = 0;
  private quietElapsed = 0;

  constructor(private readonly config: BattleConfig) {
    this.remaining = config.turnSeconds;
  }

  begin(playerId: string) {
    this.playerId = playerId;
    this.remaining = this.config.turnSeconds;
    this.phase = 'TURN_START';
  }

  attack() { this.phase = 'ATTACK'; }

  settle() {
    this.settleElapsed = this.quietElapsed = 0;
    this.phase = 'PHYSICS_SETTLING';
  }

  tick(delta: number, projectiles: number, moving: boolean) {
    switch (this.phase) {
      case 'TURN_START':
        this.phase = 'PLAYER_CONTROL';
        break;
      case 'PLAYER_CONTROL':
        this.remaining = Math.max(0, this.remaining - delta);
        if (!this.remaining) this.settle();
        break;
      case 'ATTACK':
      case 'PROJECTILE_FLIGHT':
        if (projectiles > 0) this.phase = 'PROJECTILE_FLIGHT';
        else this.settle();
        break;
      case 'PHYSICS_SETTLING':
        this.settleElapsed += delta;
        this.quietElapsed = moving ? 0 : this.quietElapsed + delta;
        if (this.quietElapsed >= this.config.settleQuietSeconds || this.settleElapsed >= this.config.settleLimitSeconds) {
          this.phase = 'TURN_END';
        }
        break;
    }
  }

  finish() { this.phase = 'BATTLE_END'; }
}
