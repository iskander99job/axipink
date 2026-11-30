import type { Container } from 'pixi.js';
import type { Player, Fighter } from './battle/player-manager';
import type { BattleResult } from './battle/battle-manager';
import type { TurnPhase } from './battle/turn-manager';

interface HudState {
  playerId?: string;
  phase: TurnPhase;
  remaining: number;
  wind: number;
  result?: BattleResult;
  disconnected?: boolean;
  transferMessage?: string;
  pauseStatus?: string;
}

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

export class BattleHud {
  private readonly hud = document.querySelector<HTMLElement>('#battle-hud')!;
  private readonly status = document.querySelector<HTMLElement>('#battle-status')!;
  private readonly windIndicator = document.querySelector<HTMLElement>('#turn-wind')!;
  private readonly timer = document.querySelector<HTMLElement>('#turn-timer')!;
  private readonly surrenderButton = document.querySelector<HTMLButtonElement>('#surrender-open')!;
  private readonly surrenderDialog = document.querySelector<HTMLElement>('#surrender-dialog')!;
  private readonly surrenderStatus = document.querySelector<HTMLElement>('#surrender-status')!;
  private readonly surrenderConfirm = document.querySelector<HTMLButtonElement>('#surrender-confirm')!;
  private readonly surrenderCancel = document.querySelector<HTMLButtonElement>('#surrender-cancel')!;
  private readonly result = document.querySelector<HTMLElement>('#battle-result')!;
  private readonly resultText = document.querySelector<HTMLElement>('#battle-result-text')!;
  private readonly overhead = document.querySelector<HTMLElement>('#battle-overhead')!;
  private readonly scoreboard = document.querySelector<HTMLElement>('#battle-players')!;
  private readonly labels: FighterLabel[] = [];
  private readonly scores: FighterLabel[] = [];
  private disposed = false;
  private readonly notices = new Set<{ element: HTMLElement; x: number; y: number; start: number }>();

  constructor(private readonly world: Container, private readonly players: readonly Player[],
    private readonly fighters: readonly Fighter[], private readonly maxHp: number,
    private readonly localPlayerId: string | undefined, locked: () => boolean,
    onOpen: () => void, surrender: () => boolean | Promise<boolean>) {
    this.overhead.replaceChildren();
    this.scoreboard.replaceChildren();
    for (const fighter of fighters) {
      const player = players.find(({ id }) => id === fighter.ownerId)!;
      const tag = document.createElement('div');
      tag.className = 'fighter-label';
      const label = document.createElement('div');
      label.textContent = player.name;
      const hp = document.createElement('progress');
      hp.max = this.maxHp;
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
    this.surrenderConfirm.disabled = false;
    this.surrenderDialog.hidden = true;
    this.surrenderButton.onclick = () => {
      if (locked()) return;
      this.surrenderStatus.hidden = true;
      this.surrenderDialog.hidden = false;
      onOpen();
      this.surrenderCancel.focus();
    };
    const cancel = () => {
      this.surrenderDialog.hidden = true;
      this.surrenderButton.focus();
    };
    this.surrenderCancel.onclick = cancel;
    this.surrenderConfirm.onclick = async () => {
      this.surrenderConfirm.disabled = true;
      this.surrenderStatus.hidden = true;
      let accepted = false;
      try { accepted = await surrender(); } catch { /* Report failure in the dialog. */ }
      if (this.disposed) return;
      this.surrenderConfirm.disabled = false;
      if (accepted) {
        this.surrenderDialog.hidden = true;
      } else if (!this.surrenderDialog.hidden) {
        this.surrenderStatus.textContent = 'Не удалось подтвердить сдачу. Попробуйте ещё раз.';
        this.surrenderStatus.hidden = false;
      }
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
  }

  get inputOpen() { return this.surrenderDialog.hidden; }

  damage(damage: number, x: number, y: number) {
    const element = document.createElement('div');
    element.className = 'battle-damage';
    element.textContent = `−${damage}`;
    this.overhead.append(element);
    this.notices.add({ element, x, y, start: performance.now() });
  }

  render(now: number, shake: { x: number; y: number }, state: HudState,
    hpAt: (slot: number) => number, viewAt: (slot: number) => Container | undefined) {
    const { players, fighters } = this;
    const active = players.find(({ id }) => id === state.playerId);
    const status = state.pauseStatus ?? [active?.name, phaseLabels[state.phase]].filter(Boolean).join(' · ');
    if (this.status.textContent !== status) this.status.textContent = status;
    const timer = `${Math.ceil(state.remaining - 1e-9)} с`;
    if (this.timer.textContent !== timer) this.timer.textContent = timer;
    const wind = state.wind === 0 ? 'Штиль' : `${state.wind < 0 ? '←' : '→'} ${Math.abs(state.wind)}`;
    if (this.windIndicator.textContent !== wind) this.windIndicator.textContent = wind;

    this.world.updateLocalTransform();
    fighters.forEach((fighter, slot) => {
      const hp = hpAt(slot);
      const elements = this.labels[slot];
      const score = this.scores[slot];
      const scoreText = `${hp} / ${this.maxHp}`;
      const isActive = fighter.ownerId === state.playerId && !state.result && !state.disconnected;
      if (score.hp.value !== hp) score.hp.value = hp;
      if (score.number.textContent !== scoreText) score.number.textContent = scoreText;
      score.root.classList.toggle('active', isActive);
      const actor = viewAt(slot);
      const hidden = !actor?.visible || hp <= 0;
      if (elements.root.hidden !== hidden) elements.root.hidden = hidden;
      if (!actor?.visible || hp <= 0) return;
      if (elements.hp.value !== hp) elements.hp.value = hp;
      if (elements.number.textContent !== String(hp)) elements.number.textContent = String(hp);
      elements.root.classList.toggle('active', isActive);
      const anchor = this.world.localTransform.apply(actor.position);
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
    const result = state.result;
    if ((result || state.disconnected) && this.result.hidden) {
      this.surrenderButton.hidden = this.surrenderDialog.hidden = true;
      if (state.disconnected) {
        this.resultText.textContent = state.transferMessage ?? 'Соединение прервано';
      } else if (!result || 'draw' in result) {
        this.resultText.textContent = 'Ничья';
      } else if (this.localPlayerId) {
        this.resultText.textContent = result.winnerId === this.localPlayerId ? 'Победа' : 'Поражение';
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
    this.disposed = true;
    this.surrenderButton.onclick = this.surrenderConfirm.onclick = this.surrenderCancel.onclick = null;
    this.surrenderDialog.onkeydown = null;
    this.surrenderDialog.hidden = true;
    this.hud.hidden = this.overhead.hidden = this.result.hidden = true;
    this.overhead.replaceChildren();
    this.scoreboard.replaceChildren();
    this.notices.clear();
  }
}
