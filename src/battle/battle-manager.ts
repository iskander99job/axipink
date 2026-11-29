import { shotgunId, weaponRegistry } from '../weapon-config';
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
  { type: 'CHARGE' | 'USE_UTILITY' } |
  { type: 'ATTACK'; weapon: string; angle: number; direction: -1 | 1; power: number; boundedSettle?: boolean };
export type BattleCommand = BattleAction & { playerId: string; characterId: string };

export type BattleEvent = { id: string; damage: number; dead: boolean };
export type BattleResult = { winnerId: string } | { draw: true };

export class BattleManager {
  readonly participants: PlayerManager;
  readonly turn: TurnManager;
  readonly health: HealthSystem;
  private readonly firstPlayerId?: string;
  private readonly damage = new DamageSystem();
  result?: BattleResult;

  constructor(private readonly config: BattleConfig, createId: () => string, random = Math.random) {
    this.participants = new PlayerManager(config.participants, createId);
    const { players } = this.participants;
    this.firstPlayerId = players[Math.floor(random() * players.length)]?.id;
    this.health = new HealthSystem(this.participants.fighters.map(({ id }) => id), config.maxHp);
    this.turn = new TurnManager(config, random);
  }

  get activeFighter() {
    return this.participants.fighters.find(({ ownerId, id }) => ownerId === this.turn.playerId && this.health.hp(id) > 0);
  }

  get canControl() { return this.turn.phase === 'PLAYER_CONTROL' && this.activeFighter !== undefined; }

  get shotgunShotsRemaining() {
    const capacity = weaponRegistry.get(shotgunId)!.hitscan!.shotsPerTurn;
    return Math.max(0, capacity - (this.turn.attackWeapon === shotgunId ? this.turn.attackShots : 0));
  }

  get canMove() { return (this.turn.phase === 'PLAYER_CONTROL' || this.turn.phase === 'RETREAT') && this.activeFighter !== undefined; }

  dispatch(command: BattleCommand) {
    if (command.playerId !== this.turn.playerId || command.characterId !== this.activeFighter?.id) return false;
    if (command.type === 'MOVE') return this.canMove;
    if (!this.canControl) return false;
    if (command.type === 'EQUIP' || command.type === 'ATTACK') {
      const weapon = weaponRegistry.get(command.weapon);
      const locked = this.turn.attackWeapon;
      if (locked && command.weapon !== locked && (command.type === 'ATTACK' || !weapon?.teleport)) return false;
      if (command.type === 'ATTACK') {
        this.turn.attack(command.weapon, weapon?.hitscan?.shotsPerTurn ?? 1, command.boundedSettle);
      }
    }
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

  explosion(id: string, position: DamagePoint, profile: DamageProfile, targets: Iterable<{ id: string; position: DamagePoint }>, directId?: string) {
    if (this.result) return [];
    return this.damage.fromExplosion(id, position, profile, targets, directId)
      .map(({ id: targetId, amount }) => this.applyDamage(targetId, amount)).filter((event) => event.damage > 0);
  }

  directHit(id: string, amount: number) {
    if (!this.result) return this.applyDamage(id, amount);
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
      this.turn.settle();
    }
    this.turn.tick(delta, projectiles, moving);
  }
}
