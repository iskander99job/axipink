import type { EmitCue } from './presentation-cue';
import type { Container } from 'pixi.js';
import type { PhysicsWorld } from './physics-world';
import type { BattlePort } from './battle-port';
import { BattleManager } from './battle/battle-manager';
import type { BattleAction, BattleEvent } from './battle/battle-manager';
import { duelConfig } from './battle/battle-config';
import type { DamagePoint, DamageProfile } from './battle/damage-system';

const phaseLabels = {
  BATTLE_START: 'Начало боя',
  TURN_START: 'Начало хода',
  PLAYER_CONTROL: 'Ваш ход',
  ATTACK: 'Атака',
  PROJECTILE_FLIGHT: 'Снаряд в полёте',
  PHYSICS_SETTLING: 'Ожидание остановки',
  TURN_END: 'Конец хода',
  BATTLE_END: 'Бой завершён',
};

interface FighterLabel {
  root: HTMLElement;
  hp: HTMLProgressElement;
  number: HTMLElement;
}

export class BattleSession implements BattlePort {
  private readonly core = new BattleManager(duelConfig, () => crypto.randomUUID());
  private readonly hud = document.querySelector<HTMLElement>('#battle-hud')!;
  private readonly status = document.querySelector<HTMLElement>('#battle-status')!;
  private readonly timer = document.querySelector<HTMLElement>('#turn-timer')!;
  private readonly end = document.querySelector<HTMLButtonElement>('#end-turn')!;
  private readonly result = document.querySelector<HTMLElement>('#battle-result')!;
  private readonly resultText = document.querySelector<HTMLElement>('#battle-result-text')!;
  private readonly overhead = document.querySelector<HTMLElement>('#battle-overhead')!;
  private readonly scoreboard = document.querySelector<HTMLElement>('#battle-players')!;
  private readonly labels: FighterLabel[] = [];
  private readonly scores: HTMLElement[] = [];
  private readonly notices = new Set<{ element: HTMLElement; x: number; y: number; start: number }>();

  constructor(private readonly physics: PhysicsWorld, private readonly world: Container, private readonly locked: () => boolean, private readonly emit: EmitCue) {
    const { players, fighters } = this.core.participants;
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
      const score = document.createElement('span');
      this.scoreboard.append(score);
      this.scores.push(score);
    }
    this.hud.hidden = this.overhead.hidden = false;
    this.result.hidden = true;
    this.end.onclick = () => { if (!this.locked()) this.command({ type: 'END_TURN' }); };
    this.physics.resetScenario(fighters.length, this);
  }

  get canControl() { return this.core.canControl; }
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
    if (phase === 'TURN_START' && this.core.turn.phase === 'PLAYER_CONTROL' && this.core.canControl) {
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
    const timer = `${Math.ceil(this.core.turn.remaining)} с`;
    if (this.timer.textContent !== timer) this.timer.textContent = timer;
    this.end.disabled = !this.canControl || this.locked();

    this.world.updateLocalTransform();
    fighters.forEach((fighter, slot) => {
      const hp = this.core.health.hp(fighter.id);
      const elements = this.labels[slot];
      const name = players.find(({ id }) => id === fighter.ownerId)!.name;
      const score = `${name}: ${hp}/${this.core.health.maxHp}`;
      if (this.scores[slot].textContent !== score) this.scores[slot].textContent = score;
      const actor = this.physics.fighterAt(slot);
      elements.root.hidden = !actor?.view.visible || hp <= 0;
      if (!actor?.view.visible || hp <= 0) return;
      if (elements.hp.value !== hp) elements.hp.value = hp;
      if (elements.number.textContent !== String(hp)) elements.number.textContent = String(hp);
      elements.root.classList.toggle('active', fighter.ownerId === this.core.turn.playerId && !this.finished);
      const anchor = this.world.localTransform.apply(actor.view.position);
      elements.root.style.transform = `translate(${anchor.x + shake.x}px, ${anchor.y + shake.y - 17 * this.world.scale.y - 8}px) translate(-50%, -100%)`;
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
      this.resultText.textContent = 'draw' in result ? 'Ничья' : `Победа: ${players.find(({ id }) => id === result.winnerId)!.name}`;
      this.result.hidden = false;
    }
  }

  dispose() {
    this.end.onclick = null;
    this.hud.hidden = this.overhead.hidden = this.result.hidden = true;
    this.overhead.replaceChildren();
    this.scoreboard.replaceChildren();
    this.notices.clear();
  }
}
