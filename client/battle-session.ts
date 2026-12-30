import { rewardText } from '../shared/game/network/duel-config';
import type { ClaimMissionReward } from '../shared/game/battle/mission-rewards';
import type { FighterSelection } from '../shared/api/fighters';
import type { EmitCue } from '../shared/game/battle/presentation-cue';
import type { Container } from 'pixi.js';
import type { PhysicsWorld } from './physics-world';
import { DuelRules } from '../shared/game/battle/duel-rules';
import { BattleHud } from './battle-hud';
import type { TurnPhase } from '../shared/game/battle/turn-manager';
import { BotController } from './battle/bot-controller';
import { botBazookaLevel, botProfiles } from '../shared/game/battle/bot-config';
import type { BotDifficulty } from '../shared/game/battle/bot-config';
import { ownedWeapons, teleportUses, type BattleInventoryItem } from '../shared/game/weapons/weapon-inventory';
import { hasWeaponLevel } from '../shared/game/weapons/weapon-catalog';
import { availableWeaponConfigs, bazookaAt } from '../shared/game/weapons/weapon-config';
import { rocketWindAcceleration } from '../shared/game/battle/wind-config';
import { duelConfig } from '../shared/game/battle/battle-config';

export interface MissionPlayerProfile {
  nickname: string;
  avatarUrl: string | null;
}

export interface MissionParameters {
  readonly difficulty: BotDifficulty;
  readonly player: { readonly maxHp: number; readonly appearance: FighterSelection };
  readonly bot: { readonly maxHp: number; readonly appearance: FighterSelection };
}

export function prepareMissionArsenal(inventory: readonly BattleInventoryItem[], difficulty: BotDifficulty) {
  const player = ownedWeapons(inventory, hasWeaponLevel);
  const loadouts = [player, { bazooka: botBazookaLevel(difficulty, player.bazooka) }] as const;
  const teleportStock = [teleportUses(inventory, hasWeaponLevel), 0] as const;
  const configs = availableWeaponConfigs(loadouts, teleportStock);
  return { inventory, loadouts, teleportStock, configs };
}

export class BattleSession extends DuelRules {
  private readonly bot: BotController;
  private readonly botId: string;
  private readonly hud: BattleHud;
  private readonly loadout;
  private rewardRequested = false;
  private disposed = false;
  constructor(physics: PhysicsWorld, world: Container, locked: () => boolean,
    private readonly emit: EmitCue, mission: MissionParameters, arsenal: ReturnType<typeof prepareMissionArsenal>,
    resetWeaponInput: () => void,
    private readonly claimMissionReward?: ClaimMissionReward, profile?: MissionPlayerProfile) {
    let serial = 0;
    super(physics, { ...duelConfig, participants: [
      { name: 'Игрок', maxHp: mission.player.maxHp },
      { name: 'Бот', maxHp: mission.bot.maxHp },
    ] }, () => String(++serial), ({ id, damage, dead }, actor, blast) => {
      if (damage) {
        const { players, fighters } = this.core.participants;
        if (blast?.attackerId === players[0].id && id === fighters[1].id) this.bot.rememberHit(blast);
        emit({ type: 'damage' });
        this.hud.damage(damage, actor.position.x, actor.position.y);
      }
      if (dead) emit({ type: 'death' });
    }, (phase) => this.onPhase(phase), emit);
    const { players, fighters } = this.core.participants;
    this.botId = players[1].id;
    const weapon = bazookaAt(arsenal.loadouts[1].bazooka);
    const session = this;
    this.bot = new BotController(botProfiles[mission.difficulty], {
      get position() { return physics.character.position; },
      get target() { return physics.fighterAt(0).position; },
      get facing() { return physics.character.facing; },
      get terrainRevision() { return physics.botTerrainRevision; },
      get grounded() { return physics.character.onGround; },
      get ready() { return physics.character.canAim && physics.fighterAt(0).enabled; },
      get aimDegrees() { return physics.weapon.aim.angle * 180 / Math.PI; },
      get power() { return physics.weapon.power; },
      weapon,
      gravity: physics.gravity * weapon.projectile.gravityScale,
      get wind() { return rocketWindAcceleration(session.wind); },
      width: physics.arenaWidth,
      height: physics.arenaHeight,
      destination: (direction, kind, walkSteps) => physics.botDestination(direction, kind, walkSteps),
      projectileHit: (from, to) => physics.projectileTerrainHit(from, to, weapon.projectile.radius),
      canWalk: (direction) => physics.canWalk(direction),
      ray: (angle, facing) => {
        const { muzzle, direction } = physics.character.renderer.weaponRay(weapon.held, angle, facing);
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
      charge: () => this.command({ type: 'CHARGE' }) && physics.weapon.hold(physics.character),
      fire: () => physics.weapon.release(),
      cancelCharge: () => physics.weapon.cancel(),
    });
    const hudPlayers = players.map((player, index) => index === 0 ? {
      ...player,
      appearance: mission.player.appearance,
      nickname: profile?.nickname.trim() || undefined,
      avatarUrl: profile?.avatarUrl ?? undefined,
    } : { ...player, appearance: mission.bot.appearance });
    this.loadout = arsenal.loadouts[0];
    this.hud = new BattleHud(world, hudPlayers, fighters,
      ({ id }) => this.core.health.maxHp(id), players[0].id,
      () => this.finished || locked(), () => {
        if (!this.botTurn) {
          resetWeaponInput();
          physics.weapon.cancelCharge();
        }
      }, (weapon) => !locked() && !this.botTurn && physics.equipWeapon(weapon), () => {
        if (!this.surrender(players[0].id)) return false;
        emit({ type: 'defeat' });
        return true;
      }, Promise.resolve(arsenal.inventory));
    this.selectedWeapon = () => physics.selectedWeaponAt(0);
    this.teleportRemaining = () => physics.teleportRemainingAt(0);
    this.viewAt = (slot) => physics.fighterAt(slot)?.view;
    physics.resetScenario(fighters.length, this);
    physics.setLoadouts(arsenal.loadouts, arsenal.teleportStock);
  }

  get botTurn() { return this.core.turn.playerId === this.botId; }
  get canControl() { return this.canAct && !this.botTurn && this.hud.inputOpen; }
  get canMove() { return this.core.canMove && !this.botTurn && this.hud.inputOpen; }
  get retreating() { return this.core.turn.phase === 'RETREAT'; }

  botInput(seconds: number) {
    if (!this.botTurn) return;
    if (this.retreating && this.core.canMove) return this.bot.retreat(this.core.turn.remaining, seconds);
    if (this.canAct) return this.bot.step(seconds, this.core.turn.remaining);
  }
  private onPhase(phase: TurnPhase) {
    if (phase === 'TURN_START' && this.core.turn.phase === 'PLAYER_CONTROL' && this.core.canControl) {
      if (this.botTurn) this.bot.reset();
      this.emit({ type: 'turn-start' });
    }
    const result = this.core.result;
    if (phase !== 'BATTLE_END' && result && 'winnerId' in result) {
      const firstSeat = this.core.participants.players[0]?.id;
      this.emit({ type: result.winnerId === firstSeat ? 'victory' : 'defeat' });
    }
  }

  private readonly selectedWeapon;
  private readonly teleportRemaining;
  private readonly viewAt: (slot: number) => Container | undefined;
  private readonly hpAt = (slot: number) => this.core.health.hp(this.core.participants.fighters[slot].id);

  render(now: number, shake: { x: number; y: number }) {
    const { phase, playerId, remaining, wind } = this.core.turn;
    this.hud.setWeapons(this.loadout, this.selectedWeapon(), this.teleportRemaining());
    const result = this.core.result;
    this.hud.render(now, shake, { phase, playerId, remaining, wind,
      weaponLocked: this.core.turn.equipLocked || (this.core.canControl && !this.canAct), result }, this.hpAt, this.viewAt);
    if (!result || 'draw' in result || result.winnerId !== this.core.participants.players[0].id ||
      this.rewardRequested || !this.claimMissionReward) return;
    this.rewardRequested = true;
    this.hud.showMissionReward('Начисляем награду…');
    void this.claimMissionReward().then(reward => {
      if (!this.disposed) {
        this.hud.showMissionReward(reward ? rewardText(reward) : 'Награда недоступна без входа в профиль.');
      }
    }).catch(() => {
      if (!this.disposed) this.hud.showMissionReward('Не удалось подтвердить начисление награды.');
    });
  }

  dispose() {
    this.disposed = true;
    this.hud.dispose();
  }
}
