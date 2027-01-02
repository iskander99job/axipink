import { windConfig } from '../shared/game/battle/wind-config';
import { isBattleWeapon } from '../shared/game/weapons/weapon-inventory';
import { defaultWeapon } from '../shared/game/weapons/weapon-config';
import type { WeaponId, WeaponLevels } from '../shared/game/weapons/weapon-types';
import { fighterImage } from './fighter-assets';
import { capsuleHalfHeight } from '../shared/game/character/weapon-pose';
import { starterFighter } from './network/fighters-api';
import { rewardText, type DuelReward } from '../shared/game/network/duel-config';
import type { WeaponLevel } from '../shared/api/arsenal';
import { catalogLevels, weaponNames } from '../shared/game/weapons/weapon-catalog';
import { levelIcons } from './weapon-assets';
import { keepDialogFocus } from './ui/dialogs/focus';
import { Point, type Container } from 'pixi.js';
import type { Player, Fighter } from '../shared/game/battle/player-manager';
import type { BattleResult } from '../shared/game/battle/battle-manager';
import type { TurnPhase } from '../shared/game/battle/turn-manager';

export interface HudState {
  rewards?: readonly DuelReward[];
  playerId?: string;
  phase: TurnPhase;
  remaining: number;
  wind: number;
  result?: BattleResult;
  disconnected?: string;
  surrenderRecovery?: boolean;
  pauseStatus?: string;
  weaponLocked?: boolean;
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
  number: HTMLElement;
  lastHp?: number;
}

interface HudPlayer extends Player {
  readonly nickname?: string;
}

function battleAvatarUrl(value?: string) {
  if (!value || !/^https?:\/\//i.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.href;
  } catch {
    // The selected fighter supplies the fallback.
  }
  return undefined;
}

export class BattleHud {
  private readonly hud = document.querySelector<HTMLElement>('#battle-hud')!;
  private readonly status = document.querySelector<HTMLElement>('#battle-status')!;
  private readonly windIndicator = document.querySelector<HTMLElement>('#turn-wind')!;
  private readonly windLabel = this.windIndicator.querySelector('span')!;
  private readonly windArrows = this.windIndicator.querySelectorAll('.wind-arrow');
  private lastWind?: number;
  private lastSeconds?: number;
  private readonly timer = document.querySelector<HTMLElement>('#turn-timer')!;
  private readonly inventoryButton = document.querySelector<HTMLButtonElement>('#inventory-open')!;
  private readonly inventoryOverlay = document.querySelector<HTMLElement>('#battle-inventory')!;
  private readonly weaponSlots = {
    bazooka: this.inventoryOverlay.querySelector<HTMLButtonElement>('[data-weapon="bazooka"]')!,
    teleport_grenade: this.inventoryOverlay.querySelector<HTMLButtonElement>('[data-weapon="teleport_grenade"]')!,
    shotgun: this.inventoryOverlay.querySelector<HTMLButtonElement>('[data-weapon="shotgun"]')!,
    grenade: this.inventoryOverlay.querySelector<HTMLButtonElement>('[data-weapon="grenade"]')!,
  };
  private readonly pickedWeapon = this.inventoryOverlay.querySelector<HTMLElement>('.battle-inventory-selection')!;
  private readonly displayedLevels: Partial<Record<WeaponId, number>> = {};
  private displayedTeleportStock?: number;
  private displayedSelection?: WeaponId;
  private displayedSelectedLevel?: number;
  private readonly surrenderButton = document.querySelector<HTMLButtonElement>('#surrender-open')!;
  private readonly surrenderDialog = document.querySelector<HTMLElement>('#surrender-dialog')!;
  private readonly surrenderConfirm = document.querySelector<HTMLButtonElement>('#surrender-confirm')!;
  private readonly surrenderCancel = document.querySelector<HTMLButtonElement>('#surrender-cancel')!;
  private readonly surrenderLoading = document.querySelector<HTMLElement>('#surrender-loading')!;
  private readonly recoverButton = document.querySelector<HTMLButtonElement>('#battle-recover')!;
  private readonly result = document.querySelector<HTMLElement>('#battle-result')!;
  private readonly winArt = document.querySelector<HTMLElement>('#result-art-win')!;
  private readonly loseArt = document.querySelector<HTMLElement>('#result-art-lose')!;
  private readonly missionRewardStatus = document.querySelector<HTMLElement>('#mission-reward-status')!;
  private readonly resultText = document.querySelector<HTMLElement>('#battle-result-text')!;
  private readonly overhead = document.querySelector<HTMLElement>('#battle-overhead')!;
  private readonly scoreboard = document.querySelector<HTMLElement>('#battle-players')!;
  private readonly labels: (FighterLabel & { name: HTMLElement; x?: number; y?: number })[] = [];
  private readonly scores: (FighterLabel & { hp: HTMLProgressElement; avatar: HTMLElement; nickname: HTMLElement; avatarUrl?: string })[] = [];
  private readonly anchor = new Point();
  private readonly notices = new Set<{ element: HTMLElement; x: number; y: number; start: number }>();

  private players: readonly HudPlayer[] = [];
  private surrenderErrorUntil = 0;

  constructor(private readonly world: Container, players: readonly HudPlayer[],
    private readonly fighters: readonly Fighter[], maxHpFor: (fighter: Fighter, slot: number) => number,
    private readonly localPlayerId: string | undefined, locked: () => boolean,
    onOpen: () => void, equip: (weapon: WeaponId) => boolean, surrender: () => boolean | Promise<boolean>,
    inventory?: Promise<readonly WeaponLevel[]>, private readonly mode?: 'online-duel') {
    this.overhead.replaceChildren();
    this.scoreboard.replaceChildren();
    for (const [slot, fighter] of fighters.entries()) {
      const player = players.find(({ id }) => id === fighter.ownerId)!;
      const tag = document.createElement('div');
      tag.className = 'fighter-label';
      const label = document.createElement('div');
      const number = document.createElement('span');
      tag.append(label, number);
      this.overhead.append(tag);
      this.labels.push({ root: tag, name: label, number });
      const score = document.createElement('div');
      const local = player.id === (localPlayerId ?? players[0]?.id);
      score.style.order = local ? '0' : '1';
      score.className = local ? 'fighter' : 'fighter fighter-right';
      const avatar = document.createElement('span');
      avatar.className = 'avatar';
      avatar.setAttribute('aria-hidden', 'true');

      const stats = document.createElement('div');
      stats.className = 'fighter-stats';
      const health = document.createElement('div');
      health.className = 'health';
      const bar = document.createElement('progress');
      bar.max = maxHpFor(fighter, slot);
      const value = document.createElement('span');
      value.setAttribute('aria-hidden', 'true');
      if (mode === 'online-duel') {
        bar.value = bar.max;
        bar.setAttribute('aria-hidden', 'true');
        number.className = value.className = 'duel-health-value';
      }
      health.append(bar, value);
      const nickname = document.createElement('div');
      nickname.className = 'nickname';
      stats.append(health, nickname);
      score.append(avatar, stats);
      this.scoreboard.append(score);
      this.scores.push({ root: score, hp: bar, number: value, avatar, nickname });
    }
    this.setPlayers(players);
    this.hud.hidden = this.overhead.hidden = false;
    this.showMissionReward('');
    this.result.hidden = this.surrenderLoading.hidden = this.recoverButton.hidden = true;
    this.setInventory([]);
    this.setWeapons({}, defaultWeapon);
    this.inventoryButton.hidden = false;
    this.inventoryButton.disabled = true;
    this.hideInventory();
    const closeInventory = () => this.hideInventory(true);
    const openInventory = () => {
      if (!this.inventoryOverlay.hidden) {
        closeInventory();
        return;
      }
      if (this.inventoryButton.disabled || !this.result.hidden || !this.inputOpen) return;
      this.inventoryOverlay.hidden = false;
      this.inventoryButton.setAttribute('aria-expanded', 'true');
      onOpen();
      this.weaponSlots[this.displayedSelection ?? defaultWeapon].focus({ preventScroll: true });
    };
    this.inventoryButton.onclick = openInventory;
    void inventory?.then(items => {
      if (this.inventoryButton.onclick !== openInventory) return;
      this.setInventory(items);
    });
    this.inventoryOverlay.onclick = (event) => {
      const target = event.target;
      if (target === this.inventoryOverlay) closeInventory();
      if (!(target instanceof Element)) return;
      const button = target.closest<HTMLButtonElement>('button[data-weapon]:enabled');
      if (isBattleWeapon(button?.dataset.weapon) && !this.inventoryButton.disabled && equip(button.dataset.weapon)) {
        if (this.hud.closest('#game-shell[data-mobile="false"]')) {
          this.hideInventory();
          this.hud.focus({ preventScroll: true });
        } else {
          closeInventory();
        }
      }
    };
    this.inventoryOverlay.onkeydown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeInventory();
      } else {
        keepDialogFocus(event, this.inventoryOverlay);
      }
    };
    this.surrenderButton.hidden = false;
    this.surrenderDialog.hidden = true;
    this.surrenderButton.onclick = () => {
      if (locked() || !this.surrenderLoading.hidden || !this.inventoryOverlay.hidden) return;
      this.surrenderDialog.hidden = false;
      onOpen();
      this.surrenderCancel.focus();
    };
    const cancel = () => {
      this.surrenderDialog.hidden = true;
      this.surrenderButton.focus();
    };
    this.surrenderCancel.onclick = cancel;
    const confirm = () => {
      if (this.surrenderDialog.hidden || locked()) return;
      const submitted = surrender();
      if (typeof submitted === 'boolean') {
        if (submitted) this.surrenderDialog.hidden = true;
        return;
      }
      this.surrenderErrorUntil = 0;
      this.surrenderDialog.hidden = true;
      this.surrenderLoading.hidden = false;
      this.surrenderLoading.querySelector<HTMLElement>('[role="dialog"]')!.focus({ preventScroll: true });
      void submitted.then(resolved => {
        if (resolved || this.surrenderConfirm.onclick !== confirm || this.surrenderLoading.hidden) return;
        this.surrenderLoading.hidden = true;
        this.surrenderErrorUntil = performance.now() + 5000;
        this.surrenderButton.hidden = false;
        this.surrenderButton.focus();
      });
    };
    this.surrenderConfirm.onclick = confirm;
    this.surrenderDialog.onkeydown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        cancel();
      } else {
        keepDialogFocus(event, this.surrenderDialog);
      }
    };
    this.surrenderLoading.onkeydown = (event) => keepDialogFocus(event, this.surrenderLoading);
    this.result.onkeydown = (event) => keepDialogFocus(event, this.result);
  }

  setWeapons(levels: WeaponLevels, selected: WeaponId, teleportRemaining = 0) {
    this.setWeaponSlot('bazooka', levels.bazooka ?? 1);
    this.setWeaponSlot('grenade', levels.grenade);
    this.setWeaponSlot('shotgun', levels.shotgun);
    this.setWeaponSlot('teleport_grenade', levels.teleport_grenade, teleportRemaining);
    const level = levels[selected] ?? 1;
    if (selected === this.displayedSelection && level === this.displayedSelectedLevel) return;
    this.displayedSelection = selected;
    this.displayedSelectedLevel = level;
    this.pickedWeapon.textContent = catalogLevels(selected)?.get(level)?.displayName ?? weaponNames[selected];
    for (const [id, slot] of Object.entries(this.weaponSlots)) slot.setAttribute('aria-pressed', String(selected === id));
  }

  private weaponIcon(key: WeaponId, level: number) {
    return levelIcons[`../assets/weapons/${key}/level${level}/icon.webp`];
  }

  private setWeaponSlot(key: WeaponId, level?: number, remaining?: number) {
    const slot = this.weaponSlots[key];
    const disabled = !level || remaining === 0;
    const stockChanged = key === 'teleport_grenade' && this.displayedTeleportStock !== remaining;
    if (this.displayedLevels[key] === level && slot.disabled === disabled && !stockChanged) return;
    if (key === 'teleport_grenade') this.displayedTeleportStock = remaining;
    this.displayedLevels[key] = level;
    slot.disabled = disabled;
    if (level) slot.removeAttribute('aria-hidden');
    else slot.setAttribute('aria-hidden', 'true');
    const image = slot.querySelector('img')!;
    image.hidden = !level;
    const ammo = slot.querySelector<HTMLElement>('.battle-inventory-ammo')!;
    ammo.hidden = !level;
    if (level) {
      const icon = this.weaponIcon(key, level);
      if (icon && image.getAttribute('src') !== icon) image.src = icon;
      ammo.textContent = remaining === undefined ? '∞' : String(remaining);
      const name = catalogLevels(key)?.get(level)?.displayName ?? weaponNames[key];
      slot.setAttribute('aria-label', `${name}, ${remaining === undefined ? 'неограниченный боезапас' : 'осталось ' + remaining}`);
    }
  }

  private setInventory(items: readonly WeaponLevel[]) {
    const slots = this.inventoryOverlay.querySelectorAll<HTMLElement>('span.battle-inventory-slot');
    let index = 0;
    for (const { weapon_key: key, level } of items) {
      if (isBattleWeapon(key) || !Object.hasOwn(weaponNames, key)) continue;
      const icon = levelIcons[`../assets/weapons/${key}/level${level}/icon.webp`];
      if (!icon) continue;
      const slot = slots[index++];
      if (!slot) break;
      const image = document.createElement('img');
      image.src = icon;
      image.alt = catalogLevels(key)?.get(level)?.displayName ?? weaponNames[key];
      image.draggable = false;
      slot.title = image.alt;
      slot.removeAttribute('aria-hidden');
      slot.replaceChildren(image);
    }
    for (const slot of Array.from(slots).slice(index)) {
      slot.replaceChildren();
      slot.removeAttribute('title');
      slot.setAttribute('aria-hidden', 'true');
    }
  }

  setMaximums(maxima: readonly number[]) {
    this.scores.forEach((score, slot) => {
      score.hp.max = maxima[slot];
      score.lastHp = undefined;
    });
  }

  setPlayers(players: readonly HudPlayer[]) {
    if (players === this.players) return;
    this.players = players;
    this.fighters.forEach((fighter, slot) => {
      const player = players.find(({ id }) => id === fighter.ownerId);
      if (!player) return;
      const score = this.scores[slot];
      const { avatar, hp, nickname } = score;
      this.labels[slot].name.textContent = player.name;
      hp.setAttribute('aria-label', `Здоровье: ${player.name}`);
      nickname.textContent = this.mode === 'online-duel' ? player.name :
        player.xp === undefined ? player.nickname ?? player.name : `${player.name} · ${player.xp} XP`;
      avatar.style.backgroundImage = `url("${fighterImage(player.appearance ?? starterFighter, 'battle')}")`;
      const url = battleAvatarUrl(player.avatarUrl);
      if (score.avatarUrl === url) return;
      score.avatarUrl = url;
      avatar.replaceChildren();
      if (url) {
        const image = document.createElement('img');
        image.alt = '';
        image.hidden = true;
        image.onerror = () => image.remove();
        image.onload = () => { image.hidden = false; };
        image.src = url;
        avatar.append(image);
      }
    });
  }

  get inputOpen() { return this.surrenderDialog.hidden && this.surrenderLoading.hidden && this.inventoryOverlay.hidden; }

  damage(damage: number, x: number, y: number) {
    const element = document.createElement('div');
    element.className = 'battle-damage';
    element.textContent = `−${damage}`;
    this.overhead.append(element);
    this.notices.add({ element, x, y, start: performance.now() });
  }

  render(now: number, shake: { x: number; y: number }, state: HudState,
    hpAt: (slot: number) => number | undefined, viewAt: (slot: number) => Container | undefined) {
    const hideSurrender = state.phase === 'BATTLE_START' || !!state.result || !!state.disconnected || !this.surrenderLoading.hidden;
    if (this.surrenderButton.hidden !== hideSurrender) this.surrenderButton.hidden = hideSurrender;
    const { players, fighters } = this;
    const localId = this.localPlayerId ?? players[0]?.id;
    const canOpenInventory = localId !== undefined && state.playerId === localId &&
      state.phase === 'PLAYER_CONTROL' && !state.weaponLocked && !state.pauseStatus && !state.result && !state.disconnected && this.surrenderLoading.hidden;
    if (this.inventoryButton.disabled === canOpenInventory) this.inventoryButton.disabled = !canOpenInventory;
    if (!canOpenInventory && !this.inventoryOverlay.hidden) this.hideInventory();
    const turnLabel = state.playerId === localId ? 'Ваш ход' : 'Ход соперника';
    const status = now < this.surrenderErrorUntil
      ? 'Не удалось завершить поединок. Попробуйте ещё раз.'
      : state.pauseStatus ?? (state.phase === 'PLAYER_CONTROL' ? turnLabel : phaseLabels[state.phase]);
    if (this.status.textContent !== status) this.status.textContent = status;

    const seconds = Math.max(0, Math.ceil(state.remaining - 1e-9));
    if (this.lastSeconds !== seconds) {
      this.lastSeconds = seconds;
      this.timer.textContent = String(seconds);
      this.timer.classList.toggle('urgent', seconds <= 5);
    }

    if (this.lastWind !== state.wind) {
      this.lastWind = state.wind;
      const middle = this.windArrows.length / 2;
      const limit = state.wind < 0 ? -windConfig.min : windConfig.max;
      const filled = Math.abs(state.wind) * middle / limit;
      for (const [index, arrow] of this.windArrows.entries()) {
        const left = index < middle;
        const distance = left ? middle - index : index - middle + 1;
        const remaining = left === (state.wind < 0) ? filled - distance : -1;
        arrow.classList.toggle('active', remaining >= 0);
        arrow.classList.toggle('partial', remaining > -1 && remaining < 0);
      }
      this.windLabel.textContent = state.wind === 0 ? 'Ветер' : `Ветер ${state.wind > 0 ? '+' : ''}${state.wind}`;
      this.windIndicator.setAttribute('aria-label', state.wind === 0 ? 'Ветер: штиль' :
        `Ветер ${Math.abs(state.wind)} ${state.wind < 0 ? 'влево' : 'вправо'}`);
    }

    this.world.updateLocalTransform();
    fighters.forEach((fighter, slot) => {
      const hp = hpAt(slot);
      const elements = this.labels[slot];
      const score = this.scores[slot];
      const isActive = fighter.ownerId === state.playerId && !state.result && !state.disconnected;
      if (hp !== undefined && score.lastHp !== hp) {
        score.lastHp = hp;
        if (score.hp.value !== hp) score.hp.value = hp;
        score.number.textContent = `${hp} / ${score.hp.max}`;
        score.hp.removeAttribute('aria-hidden');
      }
      const actor = viewAt(slot);
      const hidden = isActive || !actor?.visible || (hp !== undefined && hp <= 0);
      if (elements.root.hidden !== hidden) elements.root.hidden = hidden;
      if (hidden || !actor) return;
      if (hp !== undefined && elements.lastHp !== hp) {
        elements.lastHp = hp;
        elements.number.textContent = String(hp);
      }
      const anchor = this.world.localTransform.apply(actor.position, this.anchor);
      const x = anchor.x + shake.x;
      const y = anchor.y + shake.y - (capsuleHalfHeight + 3) * this.world.scale.y - 8;
      if (elements.x !== x || elements.y !== y) {
        elements.x = x;
        elements.y = y;
        elements.root.style.transform = `translate(${x}px, ${y}px) translate(-50%, -100%)`;
      }
    });

    for (const notice of this.notices) {
      const progress = Math.max(0, (now - notice.start) / 900);
      if (progress >= 1) {
        notice.element.remove();
        this.notices.delete(notice);
        continue;
      }
      const anchor = this.world.localTransform.apply(notice, this.anchor);
      notice.element.style.transform = `translate(${anchor.x + shake.x}px, ${anchor.y + shake.y - 26 - 27 * progress}px) translate(-50%, -100%)`;
      notice.element.style.opacity = String(1 - progress);
    }
    const result = state.result;
    const showRecovery = !!state.surrenderRecovery && !result;
    const recoveryChanged = showRecovery !== !this.recoverButton.hidden;
    if ((result || state.disconnected) && (this.result.hidden || recoveryChanged)) {
      this.surrenderButton.hidden = this.surrenderDialog.hidden = this.surrenderLoading.hidden = true;
      this.recoverButton.hidden = !showRecovery;
      this.inventoryButton.hidden = true;
      this.hideInventory();
      if (state.disconnected) {
        this.resultText.textContent = state.disconnected;
      } else if (!result || 'draw' in result) {
        this.resultText.textContent = 'Ничья';
      } else if (this.localPlayerId) {
        this.resultText.textContent = result.winnerId === this.localPlayerId ? 'Победа' : 'Поражение';
      } else {
        const winner = players.find(({ id }) => id === result.winnerId)!;
        const loser = players.find(({ id }) => id !== result.winnerId)!;
        this.resultText.textContent = `Победа — ${winner.name}\nПоражение — ${loser.name}`;
      }
      this.winArt.hidden = this.resultText.textContent !== 'Победа';
      this.loseArt.hidden = this.resultText.textContent !== 'Поражение';
      const reward = state.rewards?.[players.findIndex(player => player.id === this.localPlayerId)];
      if (reward && (reward.xp || reward.coins)) this.resultText.textContent += ' · ' + rewardText(reward);
      this.result.hidden = false;
      this.result.querySelector<HTMLButtonElement>('button:not([hidden])')?.focus({ preventScroll: true });
    }
  }

  private hideInventory(restoreFocus = false) {
    this.inventoryOverlay.hidden = true;
    this.inventoryButton.setAttribute('aria-expanded', 'false');
    if (restoreFocus) this.inventoryButton.focus({ preventScroll: true });
  }

  showMissionReward(message: string) {
    this.missionRewardStatus.textContent = message;
    this.missionRewardStatus.hidden = !message;
  }

  dispose() {
    this.inventoryButton.onclick = this.inventoryOverlay.onclick = null;
    this.inventoryOverlay.onkeydown = null;
    this.hideInventory();
    this.surrenderButton.onclick = this.surrenderConfirm.onclick = this.surrenderCancel.onclick = null;
    this.surrenderDialog.onkeydown = this.surrenderLoading.onkeydown = this.result.onkeydown = null;
    this.surrenderDialog.hidden = this.surrenderLoading.hidden = true;
    this.hud.hidden = this.overhead.hidden = this.result.hidden = true;
    this.overhead.replaceChildren();
    this.scoreboard.replaceChildren();
    this.notices.clear();
  }
}
