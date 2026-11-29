import type { EmitCue } from './presentation-cue';
import type { Container } from 'pixi.js';
import type { PhysicsWorld } from './physics-world';
import { DuelRules } from './duel-rules';
import { BattleHud } from './battle-hud';
import type { TurnPhase } from './battle/turn-manager';
import { BotController } from './battle/bot-controller';
import { botProfiles } from './battle/bot-config';
import type { BotDifficulty } from './battle/bot-config';
import { defaultWeapon, dynamite, shotgun, uzi, weaponRegistry } from './weapon-config';
import { windAcceleration } from './battle/wind-config';
import { duelConfig } from './battle/battle-config';

export class BattleSession extends DuelRules {
  private readonly bot?: BotController;
  private readonly botId?: string;
  private readonly hud: BattleHud;
  constructor(physics: PhysicsWorld, world: Container, locked: () => boolean,
    private readonly emit: EmitCue, difficulty?: BotDifficulty) {
    let serial = 0;
    super(physics, difficulty
      ? { ...duelConfig, participants: [{ name: 'Игрок' }, { name: 'Бот' }] }
      : duelConfig, () => String(++serial), ({ damage, dead }, actor) => {
        if (damage) {
          emit({ type: 'damage' });
          this.hud.damage(damage, actor.position.x, actor.position.y);
        }
        if (dead) emit({ type: 'death' });
      }, (phase) => this.onPhase(phase));
    const { players, fighters } = this.core.participants;
    if (difficulty) {
      this.botId = players[1].id;
      const bazooka = weaponRegistry.get(defaultWeapon)!;
      if (!bazooka.projectile) throw Error('Базука должна использовать снаряд');
      const session = this;
      const uziBullet = { ...uzi.hitscan, rounds: 1 };
      this.bot = new BotController(botProfiles[difficulty], {
        get position() { return physics.character.position; },
        get target() { return physics.fighterAt(0).position; },
        get facing() { return physics.character.facing; },
        get terrainRevision() { return physics.botTerrainRevision; },
        get grounded() { return physics.character.onGround; },
        get settled() { return physics.character.onGround && !physics.character.moving; },
        get ready() { return physics.character.canAim && physics.fighterAt(0).enabled; },
        get aimDegrees() { return physics.weapon.aim.angle * 180 / Math.PI; },
        get power() { return physics.weapon.power; },
        shotgunHits(angle, facing) {
          return physics.hitscanHits(physics.character, physics.fighterAt(0), shotgun.held, shotgun.hitscan, angle, facing);
        },
        uziHits(angle, facing) {
          return physics.hitscanHits(physics.character, physics.fighterAt(0), uzi.held, uziBullet, angle, facing) > 0;
        },
        dynamitePlacement: () => physics.weapon.projectiles.placement(physics.character.position, dynamite.projectile),
        fireInstant: (onExecuted) => physics.weapon.fire(physics.character, onExecuted),
        get remaining() { return session.core.turn.remaining; },
        get teleportRevision() { return physics.character.teleportRevision; },
        get teleportInFlight() { return physics.weapon.projectiles.teleportInFlight; },
        teleportLanding: (impact) => physics.botTeleportLanding(impact),
        get weapon() {
          const selected = physics.weapon.selected;
          return selected?.projectile && selected.projectile.mode !== 'placed' ? selected : bazooka;
        },
        get gravity() { return physics.gravity * this.weapon.projectile.gravityScale; },
        get wind() { return this.weapon.projectile.mode === 'impact' ? windAcceleration(session.wind) : 0; },
        width: physics.arenaWidth,
        height: physics.arenaHeight,
        destination: (direction, kind, walkSteps) => physics.botDestination(direction, kind, walkSteps),
        projectileHit(from, to) { return physics.projectileTerrainHit(from, to, this.weapon.projectile.radius); },
        throwTerrainHit(from, to) {
          return physics.projectileTerrainContact(from, to, this.weapon.projectile.radius);
        },
        canWalk: (direction) => physics.canWalk(direction),
        ray(angle, facing) {
          const { muzzle, direction } = physics.character.weaponRay(this.weapon.held, angle, facing);
          const { x, y } = physics.character.position;
          return { muzzle: { x: x + muzzle.x, y: y + muzzle.y }, direction };
        },
        terrainHit: (from, to) => physics.terrainHit(from, to),
        face: (direction) => {
          if (!this.command({ type: 'FACE', direction })) return false;
          physics.character.face(direction);
          return true;
        },
        aim: (degrees) => {
          if (!this.command({ type: 'AIM', angle: degrees * Math.PI / 180 })) return false;
          physics.weapon.aim.setDegrees(degrees);
          return true;
        },
        equip: (id) => physics.weapon.equip(physics.character, id),
        charge: () => this.command({ type: 'CHARGE' }) && physics.weapon.hold(physics.character),
        fire: (onExecuted) => physics.weapon.release(onExecuted),
        cancelCharge: () => physics.weapon.cancel(),
      });
    }
    this.hud = new BattleHud(world, players, fighters, this.core.health.maxHp, difficulty ? players[0].id : undefined,
      () => this.finished || locked(), () => { if (!this.botTurn) physics.weapon.cancel(); }, () => {
        if (!this.surrender(players[0].id)) return false;
        emit({ type: 'defeat' });
        return true;
      });
    this.viewAt = (slot) => physics.fighterAt(slot)?.view;
    physics.resetScenario(fighters.length, this);
  }

  get botTurn() { return this.botId !== undefined && this.core.turn.playerId === this.botId; }
  get canControl() { return this.core.canAim && !this.botTurn && this.hud.inputOpen; }
  get canMove() { return this.core.canMove && !this.botTurn && this.hud.inputOpen; }
  get retreating() { return this.core.turn.phase === 'RETREAT'; }

  botInput(seconds: number) {
    if (!this.botTurn || !this.bot) return;
    if (this.retreating && this.core.canMove) return this.bot.retreat(this.core.turn.remaining);
    if (this.core.turn.phase === 'FIRING') {
      const tool = this.physics.weapon.toolPose;
      if (tool) this.bot.trackTool(tool.elapsed);
      else this.bot.trackBurst();
    }
    else if (this.core.canControl) return this.bot.step(seconds);
  }
  private onPhase(phase: TurnPhase) {
    if (phase === 'TURN_START' && this.core.turn.phase === 'PLAYER_CONTROL' && this.core.canControl) {
      if (this.botTurn) this.bot?.reset();
      this.emit({ type: 'turn-start' });
    }
    const result = this.core.result;
    if (phase !== 'BATTLE_END' && result && 'winnerId' in result) {
      const firstSeat = this.core.participants.players[0]?.id;
      this.emit({ type: result.winnerId === firstSeat ? 'victory' : 'defeat' });
    }
  }

  private readonly viewAt: (slot: number) => Container | undefined;
  private readonly hpAt = (slot: number) => this.core.health.hp(this.core.participants.fighters[slot].id);

  render(now: number, shake: { x: number; y: number }) {
    const { phase, playerId, remaining, wind } = this.core.turn;
    const toolLabel = this.physics.weapon.toolPose ? this.physics.weapon.selected?.label : undefined;
    this.hud.render(now, shake, { phase, playerId, remaining, wind, result: this.core.result, toolLabel }, this.hpAt, this.viewAt);
  }

  dispose() { this.hud.dispose(); }
}
