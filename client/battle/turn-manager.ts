import { rollWind } from '../../shared/game/battle/wind-config';
import type { BattleConfig } from '../../shared/game/battle/battle-config';

export type TurnPhase = 'BATTLE_START' | 'TURN_START' | 'PLAYER_CONTROL' | 'RETREAT' |
  'PROJECTILE_FLIGHT' | 'PHYSICS_SETTLING' | 'TURN_END' | 'BATTLE_END';

export class TurnManager {
  phase: TurnPhase = 'BATTLE_START';
  playerId?: string;
  remaining: number;
  private windLevel = 0;

  get wind() { return this.windLevel; }
  private settleElapsed = 0;
  private quietElapsed = 0;
  private shotTaken = false;
  private burstRemaining?: number;

  private automatic = false;

  get equipLocked() { return this.burstRemaining !== undefined || this.automatic; }
  get automaticActive() { return this.automatic; }

  startAutomatic() {
    if (this.equipLocked) return false;
    this.automatic = true;
    return true;
  }

  finishAutomatic() {
    if (!this.automatic) return false;
    this.attack();
    return true;
  }

  shotsAvailable(limit: number) {
    return this.phase === 'PLAYER_CONTROL' ? this.burstRemaining ?? limit : 0;
  }

  fireBurst(limit: number) {
    const available = this.shotsAvailable(limit);
    if (!available) return false;
    this.burstRemaining = available - 1;
    if (this.burstRemaining === 0) this.attack();
    return true;
  }

  constructor(private readonly config: BattleConfig, private readonly random: () => number) {
    this.remaining = config.turnSeconds;
  }

  begin(playerId: string) {
    this.playerId = playerId;
    this.windLevel = rollWind(this.random);
    this.shotTaken = false;
    this.burstRemaining = undefined;
    this.automatic = false;
    this.remaining = this.config.turnSeconds;
    this.phase = 'TURN_START';
  }

  attack() {
    this.automatic = false;
    this.shotTaken = true;
    this.remaining = this.config.retreatSeconds;
    this.phase = 'RETREAT';
  }

  waitForProjectiles(projectiles: number) {
    this.remaining = 0;
    if (projectiles) this.phase = 'PROJECTILE_FLIGHT';
    else this.settle();
  }

  settle() {
    this.automatic = false;
    this.remaining = 0;
    this.settleElapsed = this.quietElapsed = 0;
    this.phase = 'PHYSICS_SETTLING';
  }

  tick(delta: number, projectiles: number, moving: boolean) {
    switch (this.phase) {
      case 'TURN_START':
        this.phase = 'PLAYER_CONTROL';
        break;
      case 'PLAYER_CONTROL':
        this.remaining = this.countDown(delta);
        if (!this.remaining && !this.automatic) this.waitForProjectiles(projectiles);
        break;
      case 'RETREAT':
        this.remaining = this.countDown(delta);
        if (!this.remaining) this.waitForProjectiles(projectiles);
        break;
      case 'PROJECTILE_FLIGHT':
        if (!projectiles) this.settle();
        break;
      case 'PHYSICS_SETTLING':
        this.settleElapsed += delta;
        this.quietElapsed = moving ? 0 : this.quietElapsed + delta;
        if (this.quietElapsed >= this.config.settleQuietSeconds ||
            (!this.shotTaken && this.settleElapsed >= this.config.settleLimitSeconds)) {
          this.phase = 'TURN_END';
        }
        break;
    }
  }

  private countDown(delta: number) {
    const next = this.remaining - delta;
    return next > 1e-9 ? next : 0;
  }

  finish() { this.phase = 'BATTLE_END'; }
}
