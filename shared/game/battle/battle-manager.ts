import type { BattleConfig } from './battle-config';
import { PlayerManager } from './player-manager';
import { TurnManager } from './turn-manager';
import { HealthSystem } from './health-system';
import { DamageSystem } from './damage-system';
import type { DamagePoint, DamageProfile } from './damage-system';

export type BattleAction =
  { type: 'MOVE'; direction: -1 | 0 | 1; jump?: 'jump' | 'backflip' } |
  { type: 'EQUIP'; weapon: string } |
  { type: 'AIM'; angle: number } |
  { type: 'FACE'; direction: -1 | 1 } |
  { type: 'CHARGE' } |
  { type: 'START_AUTOMATIC' | 'FINISH_AUTOMATIC' } |
  { type: 'FIRE_SHOTGUN'; shotsPerTurn: number } |
  { type: 'ATTACK' | 'THROW_TELEPORT'; weapon: string; angle: number; direction: -1 | 1; power: number };
export type BattleCommand = BattleAction & { playerId: string; characterId: string };

export type BattleEvent = { id: string; damage: number; dead: boolean };
export type BattleResult = { winnerId: string } | { draw: true };

export class BattleManager {
  readonly participants: PlayerManager;
  readonly turn: TurnManager;
  private healthSystem: HealthSystem;
  private initialHealthLocked = false;
  private readonly firstPlayerId?: string;
  private readonly damage = new DamageSystem();
  result?: BattleResult;

  constructor(private readonly config: BattleConfig, createId: () => string, random = Math.random) {
    this.participants = new PlayerManager(config.participants, createId);
    const { players } = this.participants;
    this.firstPlayerId = players[config.firstPlayerSlot ?? Math.floor(random() * players.length)]?.id;
    this.healthSystem = this.createHealth(config.participants);
    this.turn = new TurnManager(config, random);
  }

  get health() { return this.healthSystem; }

  initializeHealth(participants: BattleConfig['participants']) {
    if (this.initialHealthLocked || this.turn.phase !== 'BATTLE_START') throw Error('Battle health is already locked.');
    this.healthSystem = this.createHealth(participants);
    this.initialHealthLocked = true;
  }

  private createHealth(participants: BattleConfig['participants']) {
    return new HealthSystem(this.participants.fighters.map(({ id }, slot) => ({
      id,
      maxHp: participants[slot].maxHp ?? this.config.maxHp,
    })));
  }

  get activeFighter() {
    return this.participants.fighters.find(({ ownerId, id }) => ownerId === this.turn.playerId && this.health.hp(id) > 0);
  }

  get canControl() { return this.turn.phase === 'PLAYER_CONTROL' && this.activeFighter !== undefined; }

  get canMove() { return (this.turn.phase === 'PLAYER_CONTROL' || this.turn.phase === 'RETREAT') && this.activeFighter !== undefined; }

  dispatch(command: BattleCommand) {
    if (command.playerId !== this.turn.playerId || command.characterId !== this.activeFighter?.id) return false;
    if (command.type === 'MOVE') return this.canMove;
    if (!this.canControl) return false;
    if (command.type === 'START_AUTOMATIC') return this.turn.startAutomatic();
    if (command.type === 'FINISH_AUTOMATIC') return this.turn.finishAutomatic();
    if (command.type === 'FIRE_SHOTGUN') return !this.turn.automaticActive && this.turn.fireBurst(command.shotsPerTurn);
    if (this.turn.equipLocked && (command.type === 'EQUIP' || command.type === 'ATTACK' ||
        command.type === 'THROW_TELEPORT' || command.type === 'CHARGE')) return false;
    if (command.type === 'ATTACK') this.turn.attack();
    return true;
  }

  surrender(playerId: string) {
    if (this.result || !this.participants.players.some(({ id }) => id === playerId)) return false;
    const opponent = this.participants.players.find(({ id }) => id !== playerId);
    if (!opponent) return false;
    this.result = { winnerId: opponent.id };
    this.turn.finish();
    return true;
  }

  explosion(id: string, position: DamagePoint, profile: DamageProfile, targets: Iterable<{ id: string; position: DamagePoint }>) {
    if (this.result) return [];
    return this.damage.fromExplosion(id, position, profile, targets)
      .map(({ id: targetId, amount }) => this.applyDamage(targetId, amount)).filter((event) => event.damage > 0);
  }

  hit(id: string, damage: number) {
    if (!this.result) return this.applyDamage(id, damage);
  }

  fall(id: string) {
    if (this.result) return;
    return this.applyDamage(id, this.health.hp(id));
  }

  private applyDamage(id: string, amount: number): BattleEvent {
    const damage = this.health.damage(id, amount);
    return { id, damage, dead: this.health.hp(id) === 0 };
  }

  tick(delta: number, projectiles: number, moving: boolean) {
    if (this.turn.phase === 'BATTLE_START' || this.turn.phase === 'TURN_END') {
      const alive = new Set(this.participants.fighters.filter(({ id }) => this.health.hp(id) > 0).map(({ ownerId }) => ownerId));
      if (this.config.victory === 'last-survivor' && alive.size <= 1) {
        const winnerId = alive.values().next().value;
        this.result = winnerId === undefined ? { draw: true } : { winnerId };
        this.turn.finish();
      } else {
        const first = this.turn.phase === 'BATTLE_START' && this.firstPlayerId;
        const next = first && alive.has(first)
          ? first
          : this.participants.nextEligible(this.turn.playerId, (id) => alive.has(id));
        if (next) {
          this.turn.begin(next);
        }
      }
      return;
    }

    if (this.turn.phase === 'PLAYER_CONTROL' &&
      (!this.activeFighter || new Set(this.participants.fighters.filter(({ id }) => this.health.hp(id) > 0).map(({ ownerId }) => ownerId)).size <= 1)) {
      this.turn.waitForProjectiles(projectiles);
    }
    this.turn.tick(delta, projectiles, moving);
  }
}
