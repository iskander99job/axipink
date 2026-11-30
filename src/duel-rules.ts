import type { CharacterController } from './character-controller';
import type { BattlePhysics } from './battle-physics';
import type { BattlePort } from './battle-port';
import { BattleManager } from './battle/battle-manager';
import type { BattleAction, BattleEvent, BattleCommand } from './battle/battle-manager';
import type { BattleConfig } from './battle/battle-config';
import type { DamagePoint, DamageProfile } from './battle/damage-system';
import type { PlayerManager } from './battle/player-manager';
import type { TurnPhase } from './battle/turn-manager';

export class DuelRules implements BattlePort {
  readonly core: BattleManager;

  constructor(protected readonly physics: BattlePhysics, config: BattleConfig, createId: () => string,
    private readonly onDamage?: (event: BattleEvent, actor: CharacterController) => void,
    private readonly onStep?: (phase: TurnPhase) => void,
    participants?: Pick<PlayerManager, 'players' | 'fighters'>) {
    this.core = new BattleManager(config, createId, Math.random, participants);
  }

  get wind() { return this.core.turn.wind; }
  get canAct() { return this.core.canAim; }
  get finished() { return this.core.result !== undefined; }

  dispatch(command: BattleCommand) { return this.core.dispatch(command); }

  command(action: BattleAction) {
    const fighter = this.core.activeFighter;
    return !!fighter && this.dispatch({ ...action, playerId: fighter.ownerId, characterId: fighter.id });
  }

  surrender(playerId: string) {
    if (!this.core.surrender(playerId)) return false;
    this.physics.weapon.detach();
    this.physics.weapon.projectiles.clear();
    return true;
  }

  fall(slot: number) {
    const fighter = this.core.participants.fighters[slot];
    if (!fighter) return;
    const event = this.core.fall(fighter.id);
    if (event) this.apply(event);
  }

  directHit(slot: number, amount: number) {
    const fighter = this.core.participants.fighters[slot];
    if (!fighter) return;
    const event = this.core.directHit(fighter.id, amount);
    if (event?.damage) this.apply(event);
  }

  explosion(id: string, position: DamagePoint, profile: DamageProfile, directSlot?: number) {
    const targets = this.core.participants.fighters.flatMap((fighter, slot) => {
      const actor = this.physics.fighterAt(slot);
      return actor?.visible && this.core.health.hp(fighter.id) > 0
        ? [{ id: fighter.id, position: actor.position }] : [];
    });
    const directId = directSlot === undefined ? undefined : this.core.participants.fighters[directSlot]?.id;
    for (const event of this.core.explosion(id, position, profile, targets, directId)) this.apply(event);
  }

  private apply(event: BattleEvent) {
    const slot = this.core.participants.fighters.findIndex(({ id }) => id === event.id);
    const actor = this.physics.fighterAt(slot);
    if (!actor) return;
    this.onDamage?.(event, actor);
    if (event.dead) actor.kill();
  }

  step(seconds: number, projectiles: number, moving: boolean) {
    const previous = this.core.turn.playerId;
    const phase = this.core.turn.phase;
    this.core.tick(seconds, projectiles, moving);
    if (phase === 'PLAYER_CONTROL' && this.core.turn.phase !== 'PLAYER_CONTROL') this.physics.weapon.cancel();
    if (phase === 'FIRING' && this.core.turn.phase !== 'FIRING') this.physics.weapon.stopTool(false);
    this.onStep?.(phase);
    if (previous === this.core.turn.playerId) return;
    const slot = this.core.participants.fighters.findIndex(({ ownerId }) => ownerId === this.core.turn.playerId);
    if (slot >= 0) this.physics.selectCharacter(slot);
  }
}
