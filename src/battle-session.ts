import type { EmitCue } from './presentation-cue';
import type { Container } from 'pixi.js';
import type { PhysicsWorld } from './physics-world';
import type { BattlePort } from './battle-port';
import { BattleManager } from './battle/battle-manager';
import type { BattleAction, BattleEvent } from './battle/battle-manager';
import { BotController } from './battle/bot-controller';
import { botProfiles } from './battle/bot-config';
import type { BotDifficulty } from './battle/bot-config';
import { weapons } from './weapon-config';
import { windAcceleration } from './battle/wind-config';
import { duelConfig } from './battle/battle-config';
import type { DamagePoint, DamageProfile } from './battle/damage-system';

const phaseLabels = {
  BATTLE_START: 'Начало боя',
  TURN_START: 'Начало хода',
  PLAYER_CONTROL: 'Ход',
  RETREAT: 'Отход',
  PROJECTILE_FLIGHT: 'Снаряд в полёте',
  PHYSICS_SETTLING: 'Ожидание остановки',
  TURN_END: 'Конец хода',
  BATTLE_END: 'Бой завершён',
};

interface FighterLabel {
  root: HTMLElement;
  hp: HTMLProgressElement;
  number: HTMLElement;
  transform?: string;
}

export class BattleSession implements BattlePort {
  private readonly core: BattleManager;
  private readonly bot?: BotController;
  private readonly botId?: string;
  private readonly hud = document.querySelector<HTMLElement>('#battle-hud')!;
  private readonly status = document.querySelector<HTMLElement>('#battle-status')!;
  private readonly windIndicator = document.querySelector<HTMLElement>('#turn-wind')!;
  private readonly timer = document.querySelector<HTMLElement>('#turn-timer')!;
  private readonly surrenderButton = document.querySelector<HTMLButtonElement>('#surrender-open')!;
  private readonly surrenderDialog = document.querySelector<HTMLElement>('#surrender-dialog')!;
  private readonly surrenderConfirm = document.querySelector<HTMLButtonElement>('#surrender-confirm')!;
  private readonly surrenderCancel = document.querySelector<HTMLButtonElement>('#surrender-cancel')!;
  private readonly result = document.querySelector<HTMLElement>('#battle-result')!;
  private readonly resultText = document.querySelector<HTMLElement>('#battle-result-text')!;
  private readonly overhead = document.querySelector<HTMLElement>('#battle-overhead')!;
  private readonly scoreboard = document.querySelector<HTMLElement>('#battle-players')!;
  private readonly labels: FighterLabel[] = [];
  private readonly scores: FighterLabel[] = [];
  private readonly notices = new Set<{ element: HTMLElement; x: number; y: number; start: number }>();

  constructor(private readonly physics: PhysicsWorld, private readonly world: Container, private readonly locked: () => boolean, private readonly emit: EmitCue, difficulty?: BotDifficulty) {
    this.core = new BattleManager(difficulty
      ? { ...duelConfig, participants: [{ name: 'Игрок' }, { name: 'Бот' }] }
      : duelConfig, () => crypto.randomUUID());
    const { players, fighters } = this.core.participants;
    if (difficulty) {
      this.botId = players[1].id;
      const weapon = weapons.bazooka;
      const session = this;
      this.bot = new BotController(botProfiles[difficulty], {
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
        get wind() { return windAcceleration(session.wind); },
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
    }
    this.overhead.replaceChildren();
    this.scoreboard.replaceChildren();
    for (const fighter of fighters) {
      const player = players.find(({ id }) => id === fighter.ownerId)!;
      const tag = document.createElement('div');
      tag.className = 'fighter-label';
      const label = document.createElement('div');
      label.textContent = player.name;
      const hp = document.createElement('progress');
      hp.max = this.core.health.maxHp;
      hp.setAttribute('aria-label', `Здоровье: ${player.name}`);
      const number = document.createElement('span');
      tag.append(label, hp, number);
      this.overhead.append(tag);
      this.labels.push({ root: tag, hp, number });
      const score = document.createElement('div');
      score.className = this.scores.length === 0 ? 'fighter' : 'fighter fighter-right';
      const avatar = document.createElement('span');
      avatar.className = this.scores.length === 0 ? 'avatar avatar-player' : 'avatar';
      avatar.setAttribute('aria-hidden', 'true');
      if (this.scores.length !== 0) avatar.textContent = '🍇';

      const stats = document.createElement('div');
      stats.className = 'fighter-stats';
      const health = document.createElement('div');
      health.className = 'health';
      const bar = hp.cloneNode() as HTMLProgressElement;
      const value = document.createElement('span');
      value.setAttribute('aria-hidden', 'true');
      health.append(bar, value);
      const nickname = document.createElement('div');
      nickname.className = 'nickname';
      nickname.textContent = player.name;
      stats.append(health, nickname);
      score.append(avatar, stats);
      this.scoreboard.append(score);
      this.scores.push({ root: score, hp: bar, number: value });
    }
    this.hud.hidden = this.overhead.hidden = false;
    this.result.hidden = true;
    this.surrenderButton.hidden = false;
    this.surrenderDialog.hidden = true;
    this.surrenderButton.onclick = () => {
      if (this.finished || this.locked()) return;
      this.surrenderDialog.hidden = false;
      if (!this.botTurn) physics.weapon.cancel();
      this.surrenderCancel.focus();
    };
    const cancel = () => {
      this.surrenderDialog.hidden = true;
      this.surrenderButton.focus();
    };
    this.surrenderCancel.onclick = cancel;
    this.surrenderConfirm.onclick = () => {
      if (!this.core.surrender(players[0].id)) return;
      this.surrenderDialog.hidden = true;
      physics.weapon.cancel();
      physics.weapon.projectiles.clear();
      this.emit({ type: 'defeat' });
    };
    this.surrenderDialog.onkeydown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        cancel();
      } else if (event.key === 'Tab') {
        event.preventDefault();
        (document.activeElement === this.surrenderCancel ? this.surrenderConfirm : this.surrenderCancel).focus();
      }
    };
    this.physics.resetScenario(fighters.length, this);
  }

  get wind() { return this.core.turn.wind; }
  get botTurn() { return this.botId !== undefined && this.core.turn.playerId === this.botId; }
  get canControl() { return this.core.canControl && !this.botTurn && this.surrenderDialog.hidden; }
  get canAct() { return this.core.canControl; }
  get canMove() { return this.core.canMove && !this.botTurn && this.surrenderDialog.hidden; }
  get retreating() { return this.core.turn.phase === 'RETREAT'; }

  botInput(seconds: number) {
    if (!this.botTurn || !this.bot) return;
    if (this.retreating && this.core.canMove) return this.bot.retreat(this.core.turn.remaining);
    if (this.canAct) return this.bot.step(seconds);
  }
  get finished() { return this.core.result !== undefined; }

  command(action: BattleAction) {
    const fighter = this.core.activeFighter;
    return !!fighter && this.core.dispatch({ ...action, playerId: fighter.ownerId, characterId: fighter.id });
  }

  fall(slot: number) {
    const fighter = this.core.participants.fighters[slot];
    if (!fighter) return;
    const event = this.core.fall(fighter.id);
    if (event) this.apply(event);
  }

  explosion(id: string, position: DamagePoint, profile: DamageProfile) {
    const targets = this.core.participants.fighters.flatMap((fighter, slot) => {
      const actor = this.physics.fighterAt(slot);
      return actor?.view.visible && this.core.health.hp(fighter.id) > 0
        ? [{ id: fighter.id, position: actor.position }] : [];
    });
    for (const event of this.core.explosion(id, position, profile, targets)) this.apply(event);
  }

  private apply(event: BattleEvent) {
    const slot = this.core.participants.fighters.findIndex(({ id }) => id === event.id);
    const actor = this.physics.fighterAt(slot);
    if (!actor) return;
    if (event.damage) {
      this.emit({ type: 'damage' });
      const element = document.createElement('div');
      element.className = 'battle-damage';
      element.textContent = `−${event.damage}`;
      this.overhead.append(element);
      this.notices.add({ element, x: actor.position.x, y: actor.position.y, start: performance.now() });
    }
    if (event.dead) {
      actor.kill();
      this.emit({ type: 'death' });
    }
  }

  step(seconds: number, projectiles: number, moving: boolean) {
    const previous = this.core.turn.playerId;
    const phase = this.core.turn.phase;
    this.core.tick(seconds, projectiles, moving);
    if (phase === 'PLAYER_CONTROL' && this.core.turn.phase === 'PHYSICS_SETTLING') this.physics.weapon.cancel();
    if (phase === 'TURN_START' && this.core.turn.phase === 'PLAYER_CONTROL' && this.core.canControl) {
      if (this.botTurn) this.bot?.reset();
      this.emit({ type: 'turn-start' });
    }
    const result = this.core.result;
    if (phase !== 'BATTLE_END' && result && 'winnerId' in result) {
      const firstSeat = this.core.participants.players[0]?.id;
      this.emit({ type: result.winnerId === firstSeat ? 'victory' : 'defeat' });
    }
    if (previous === this.core.turn.playerId) return;
    const slot = this.core.participants.fighters.findIndex(({ ownerId }) => ownerId === this.core.turn.playerId);
    if (slot >= 0) this.physics.selectCharacter(slot);
  }

  render(now: number, shake: { x: number; y: number }) {
    const { players, fighters } = this.core.participants;
    const active = players.find(({ id }) => id === this.core.turn.playerId);
    const status = [active?.name, phaseLabels[this.core.turn.phase]].filter(Boolean).join(' · ');
    if (this.status.textContent !== status) this.status.textContent = status;
    const timer = `${Math.ceil(this.core.turn.remaining - 1e-9)} с`;
    if (this.timer.textContent !== timer) this.timer.textContent = timer;
    const wind = this.wind === 0 ? 'Штиль' : `${this.wind < 0 ? '←' : '→'} ${Math.abs(this.wind)}`;
    if (this.windIndicator.textContent !== wind) this.windIndicator.textContent = wind;

    this.world.updateLocalTransform();
    fighters.forEach((fighter, slot) => {
      const hp = this.core.health.hp(fighter.id);
      const elements = this.labels[slot];
      const score = this.scores[slot];
      const scoreText = `${hp} / ${this.core.health.maxHp}`;
      const isActive = fighter.ownerId === this.core.turn.playerId && !this.finished;
      if (score.hp.value !== hp) score.hp.value = hp;
      if (score.number.textContent !== scoreText) score.number.textContent = scoreText;
      score.root.classList.toggle('active', isActive);
      const actor = this.physics.fighterAt(slot);
      const hidden = !actor?.view.visible || hp <= 0;
      if (elements.root.hidden !== hidden) elements.root.hidden = hidden;
      if (!actor?.view.visible || hp <= 0) return;
      if (elements.hp.value !== hp) elements.hp.value = hp;
      if (elements.number.textContent !== String(hp)) elements.number.textContent = String(hp);
      elements.root.classList.toggle('active', isActive);
      const anchor = this.world.localTransform.apply(actor.view.position);
      const transform = `translate(${anchor.x + shake.x}px, ${anchor.y + shake.y - 17 * this.world.scale.y - 8}px) translate(-50%, -100%)`;
      if (elements.transform !== transform) {
        elements.transform = transform;
        elements.root.style.transform = transform;
      }
    });

    for (const notice of this.notices) {
      const progress = Math.max(0, (now - notice.start) / 900);
      if (progress >= 1) {
        notice.element.remove();
        this.notices.delete(notice);
        continue;
      }
      const anchor = this.world.localTransform.apply({ x: notice.x, y: notice.y });
      notice.element.style.transform = `translate(${anchor.x + shake.x}px, ${anchor.y + shake.y - 26 - 27 * progress}px) translate(-50%, -100%)`;
      notice.element.style.opacity = String(1 - progress);
    }
    const result = this.core.result;
    if (result && this.result.hidden) {
      this.surrenderButton.hidden = this.surrenderDialog.hidden = true;
      if ('draw' in result) {
        this.resultText.textContent = 'Ничья';
      } else if (this.botId) {
        this.resultText.textContent = result.winnerId === this.botId ? 'Поражение' : 'Победа';
      } else {
        const winner = players.find(({ id }) => id === result.winnerId)!;
        const loser = players.find(({ id }) => id !== result.winnerId)!;
        this.resultText.textContent = `Победа — ${winner.name}\nПоражение — ${loser.name}`;
      }
      this.result.hidden = false;
      this.result.querySelector('button')?.focus();
    }
  }

  dispose() {
    this.surrenderButton.onclick = this.surrenderConfirm.onclick = this.surrenderCancel.onclick = null;
    this.surrenderDialog.onkeydown = null;
    this.surrenderDialog.hidden = true;
    this.hud.hidden = this.overhead.hidden = this.result.hidden = true;
    this.overhead.replaceChildren();
    this.scoreboard.replaceChildren();
    this.notices.clear();
  }
}
