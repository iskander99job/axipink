import type { CharacterController } from '../shared/game/character/character-controller';
import type { BattlePhysics } from './battle-physics';
import type { BattlePort } from './battle-port';
import { BattleManager } from '../shared/game/battle/battle-manager';
import type { BattleAction, BattleEvent, BattleCommand } from '../shared/game/battle/battle-manager';
import type { BattleConfig } from '../shared/game/battle/battle-config';
import type { Blast, DamagePoint, DamageProfile } from '../shared/game/battle/damage-system';
import type { EmitCue } from '../shared/game/battle/presentation-cue';
import type { TurnPhase } from '../shared/game/battle/turn-manager';

interface AttackBlast extends Blast { attackerId?: string }

export class DuelRules implements BattlePort {
  readonly core: BattleManager;

  constructor(private readonly physics: BattlePhysics, config: BattleConfig, createId: () => string,
    private readonly onDamage?: (event: BattleEvent, actor: CharacterController, blast?: AttackBlast) => void,
    private readonly onStep?: (phase: TurnPhase) => void, private readonly emitTimer?: EmitCue) {
    this.core = new BattleManager(config, createId);
  }

  get wind() { return this.core.turn.wind; }
  get canAct() { return this.core.canControl && !this.physics.weaponLocked; }
  get finished() { return this.core.result !== undefined; }

  dispatch(command: BattleCommand) {
    return (command.type === 'MOVE' || !this.physics.weaponLocked) && this.core.dispatch(command);
  }

  command(action: BattleAction) {
    const fighter = this.core.activeFighter;
    return !!fighter && this.dispatch({ ...action, playerId: fighter.ownerId, characterId: fighter.id });
  }

  surrender(playerId: string) {
    if (!this.core.surrender(playerId)) return false;
    this.physics.weapon.cancel();
    this.physics.weapon.projectiles.clear();
    return true;
  }

  fall(slot: number) {
    const fighter = this.core.participants.fighters[slot];
    if (!fighter) return;
    const event = this.core.fall(fighter.id);
    if (event) this.apply(event);
  }

  hit(slot: number, damage: number) {
    const fighter = this.core.participants.fighters[slot];
    const event = fighter && this.core.hit(fighter.id, damage);
    if (event) this.apply(event);
  }

  explosion(id: string, position: DamagePoint, profile: DamageProfile) {
    const targets = this.core.participants.fighters.flatMap((fighter, slot) => {
      const actor = this.physics.fighterAt(slot);
      return actor?.visible && this.core.health.hp(fighter.id) > 0
        ? [{ id: fighter.id, position: actor.position }] : [];
    });
    // A duel keeps the attacker's turn until its projectile has resolved.
    const blast = { origin: position, profile, attackerId: this.core.turn.playerId };
    for (const event of this.core.explosion(id, position, profile, targets)) this.apply(event, blast);
  }

  private apply(event: BattleEvent, blast?: AttackBlast) {
    const slot = this.core.participants.fighters.findIndex(({ id }) => id === event.id);
    const actor = this.physics.fighterAt(slot);
    if (!actor) return;
    this.onDamage?.(event, actor, blast);
    if (event.dead) actor.kill();
  }

  step(seconds: number, projectiles: number, moving: boolean) {
    const previous = this.core.turn.playerId;
    const phase = this.core.turn.phase;
    const before = Math.ceil(this.core.turn.remaining - 1e-9);
    this.core.tick(seconds, projectiles, moving);
    const remaining = Math.ceil(this.core.turn.remaining - 1e-9);
    if (this.core.turn.phase === 'PLAYER_CONTROL' && remaining >= 1 && remaining <= 5 && remaining !== before) {
      this.emitTimer?.({ type: 'timer-tick' });
    }
    if (phase === 'PLAYER_CONTROL' && this.core.turn.phase !== 'PLAYER_CONTROL') this.physics.weapon.cancel();
    this.onStep?.(phase);
    if (previous === this.core.turn.playerId) return;
    const slot = this.core.participants.fighters.findIndex(({ ownerId }) => ownerId === this.core.turn.playerId);
    if (slot >= 0) this.physics.selectCharacter(slot);
  }
}
