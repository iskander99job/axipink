import { minAimAngle, maxAimAngle, weaponRegistry } from './weapon-config';
import type { WeaponLoadout } from './weapon-controller';

export interface WeaponInputPort {
  readonly loadout?: WeaponLoadout;
  equip(id: string): void;
  fire(): boolean;
  readonly canAim: boolean;
  readonly isFiring: boolean;
  readonly toolActive: boolean;
  readonly angle: number;
  startCharge(): boolean;
  release(): void;
  cancel(): void;
  setAim(degrees: number): void;
}

const weaponIcons = import.meta.glob<string>('./assets/weapons/*.svg', { eager: true, query: '?url', import: 'default' });

const aimSpeed = 70; // Degrees per second, as in the reference controls.
type AimDirection = -1 | 1;
type FireSource = number | string;

export function bindWeaponInput(locked: () => boolean, ownsWeapon = () => true) {
  const up = document.querySelector<HTMLButtonElement>('[data-aim="up"]')!;
  const down = document.querySelector<HTMLButtonElement>('[data-aim="down"]')!;
  const fire = document.querySelector<HTMLButtonElement>('#weapon-fire')!;
  const arsenal = document.querySelector<HTMLButtonElement>('#arsenal-toggle')!;
  const grid = document.querySelector<HTMLElement>('#arsenal-grid')!;
  const backdrop = document.querySelector<HTMLElement>('#arsenal-backdrop')!;
  const currentIcon = document.querySelector<HTMLImageElement>('#arsenal-current')!;
  const abort = new AbortController();
  const options = { signal: abort.signal };
  const aimPointers = new Map<number, AimDirection>();
  const aimKeys = new Map<string, AimDirection>();
  let physics: WeaponInputPort | undefined;
  let held: FireSource | undefined;
  let wasBlocked = true;

  function closeArsenal(restoreFocus = false) {
    if (grid.hidden) return;
    grid.hidden = backdrop.hidden = true;
    arsenal.setAttribute('aria-expanded', 'false');
    if (restoreFocus && !arsenal.disabled) arsenal.focus({ preventScroll: true });
  }

  const choices = [...weaponRegistry.entries()].map(([id, config]) => {
    const icon = weaponIcons[`./assets/weapons/${config.held.art}.svg`];
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'arsenal-cell';
    button.title = config.label;
    button.setAttribute('aria-label', config.label);
    const image = new Image();
    image.alt = '';
    if (icon) image.src = icon;
    else image.hidden = true;
    const ammo = document.createElement('span');
    ammo.className = 'arsenal-ammo';
    button.append(image, ammo);
    button.addEventListener('click', () => {
      if (locked() || !physics?.canAim || physics.isFiring || held !== undefined || physics.loadout?.ammo[id] === 0) return;
      physics.equip(id);
      closeArsenal(true);
    }, options);
    return { id, config, icon, button, ammo };
  });
  grid.style.setProperty('--arsenal-columns', String(Math.min(5, choices.length)));
  grid.replaceChildren(...choices.map(({ button }) => button));

  arsenal.addEventListener('click', () => {
    if (!grid.hidden) {
      closeArsenal(true);
      return;
    }
    if (locked() || !physics?.canAim || physics.isFiring || held !== undefined) return;
    clearAim();
    grid.hidden = backdrop.hidden = false;
    arsenal.setAttribute('aria-expanded', 'true');
    choices.find(({ id, button }) => id === physics?.loadout?.selected && physics?.loadout?.ammo[id] !== 0 && !button.disabled)
      ?.button.focus({ preventScroll: true });
  }, options);
  backdrop.addEventListener('click', () => closeArsenal(true), options);

  function syncButtons() {
    up.classList.toggle('held', [...aimPointers.values(), ...aimKeys.values()].includes(1));
    down.classList.toggle('held', [...aimPointers.values(), ...aimKeys.values()].includes(-1));
    fire.classList.toggle('held', held !== undefined);
  }

  function cancelFire() {
    const pointer = held;
    held = undefined;
    if (typeof pointer === 'number' && fire.hasPointerCapture(pointer)) fire.releasePointerCapture(pointer);
    if (ownsWeapon() || pointer !== undefined) physics?.cancel();
    syncButtons();
  }

  function clearAim() {
    const pointers = [...aimPointers];
    aimPointers.clear();
    aimKeys.clear();
    for (const [id, direction] of pointers) {
      const button = direction === 1 ? up : down;
      if (button.hasPointerCapture(id)) button.releasePointerCapture(id);
    }
    syncButtons();
  }

  function cancel() {
    closeArsenal();
    clearAim();
    cancelFire();
  }

  function press(source: FireSource) {
    if (!physics || locked() || !grid.hidden || held !== undefined) return false;
    if (physics.toolActive) {
      physics.fire();
      return false;
    }
    if (!physics.canAim || physics.isFiring) return false;
    const loadout = physics.loadout;
    const weapon = loadout && weaponRegistry.get(loadout.selected);
    if (weapon?.tool || weapon?.hitscan || weapon?.projectile?.mode === 'placed') {
      physics.fire();
      return false;
    }
    if ((loadout && loadout.ammo[loadout.selected] === 0) || !physics.startCharge()) return false;
    held = source;
    syncButtons();
    return true;
  }

  function release(source: FireSource) {
    if (held !== source) return;
    held = undefined;
    if (locked()) physics?.cancel();
    else physics?.release();
    syncButtons();
  }

  for (const [button, direction] of [[up, 1], [down, -1]] as const) {
    button.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || locked()) return;
      event.preventDefault();
      button.setPointerCapture(event.pointerId);
      aimPointers.set(event.pointerId, direction);
      syncButtons();
    }, options);
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
      button.addEventListener(type, (event) => {
        if (aimPointers.delete(event.pointerId)) syncButtons();
      }, options);
    }
  }

  fire.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || locked()) return;
    event.preventDefault();
    if (press(event.pointerId)) fire.setPointerCapture(event.pointerId);
  }, options);
  fire.addEventListener('pointerup', (event) => release(event.pointerId), options);
  for (const type of ['pointercancel', 'lostpointercapture'] as const) {
    fire.addEventListener(type, (event) => { if (held === event.pointerId) cancelFire(); }, options);
  }

  window.addEventListener('keydown', (event) => {
    if (!physics || locked() || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target;
    if (!grid.hidden) {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeArsenal(true);
      }
      return;
    }
    if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, select, textarea'))) return;
    const activation = event.code === 'Space' || event.code === 'Enter';
    if (event.code === 'KeyF' || (target === fire && activation)) {
      event.preventDefault();
      if (!event.repeat) press(event.code);
      return;
    }
    const direction = event.code === 'ArrowUp' || (activation && target === up) ? 1
      : event.code === 'ArrowDown' || (activation && target === down) ? -1 : undefined;
    if (direction === undefined) return;
    event.preventDefault();
    if (!event.repeat) {
      aimKeys.set(event.code, direction);
      syncButtons();
    }
  }, options);
  window.addEventListener('keyup', (event) => {
    if (aimKeys.delete(event.code)) syncButtons();
    release(event.code);
  }, options);
  for (const button of [up, down, fire]) {
    button.addEventListener('blur', () => {
      for (const code of ['Space', 'Enter']) {
        if (aimKeys.delete(code)) syncButtons();
        if (held === code) cancelFire();
      }
    }, options);
  }

  return {
    enable(value: WeaponInputPort) {
      physics = value;
    },
    update(delta: number) {
      const blocked = !physics || locked();
      if (blocked !== wasBlocked) {
        wasBlocked = blocked;
        if (blocked) cancel();
        up.disabled = down.disabled = blocked;
      }
      const loadout = physics?.loadout;
      arsenal.disabled = blocked || !loadout || !physics?.canAim || physics.isFiring || held !== undefined;
      if (arsenal.disabled) closeArsenal();
      const current = choices.find(({ id }) => id === loadout?.selected);
      if (current?.icon && currentIcon.getAttribute('src') !== current.icon) currentIcon.src = current.icon;
      currentIcon.hidden = !current?.icon;
      const arsenalLabel = current ? `Арсенал: ${current.config.label}` : 'Арсенал';
      if (arsenal.getAttribute('aria-label') !== arsenalLabel) arsenal.setAttribute('aria-label', arsenalLabel);
      if (!grid.hidden) {
        for (const { id, config, button, ammo } of choices) {
          const count = loadout?.ammo[id];
          const limited = count !== null && count !== undefined;
          const label = limited ? `${config.label}, боеприпасы: ${count}` : config.label;
          const selected = String(id === loadout?.selected);
          if (button.getAttribute('aria-label') !== label) button.setAttribute('aria-label', label);
          if (button.getAttribute('aria-pressed') !== selected) button.setAttribute('aria-pressed', selected);
          ammo.hidden = !limited;
          if (limited && ammo.textContent !== String(count)) ammo.textContent = String(count);
          button.disabled = count === 0;
        }
      }
      const firing = physics?.isFiring === true;
      const empty = loadout?.ammo[loadout.selected] === 0;
      const tooling = physics?.toolActive === true;
      const aimDisabled = blocked || !physics?.canAim || tooling || (empty && !firing);
      const fireDisabled = blocked || (!tooling && (aimDisabled || firing));
      const fireLabel = tooling ? 'Остановить инструмент' : 'Выстрел';
      if (fire.getAttribute('aria-label') !== fireLabel) fire.setAttribute('aria-label', fireLabel);
      fire.classList.toggle('tool-active', tooling);
      if (fire.disabled !== fireDisabled) {
        fire.disabled = fireDisabled;
        if (fireDisabled && held !== undefined) cancelFire();
      }
      if (physics && !aimDisabled && delta > 0 && (aimPointers.size || aimKeys.size)) {
        let raising = false, lowering = false;
        for (const direction of aimPointers.values()) {
          raising ||= direction === 1;
          lowering ||= direction === -1;
        }
        for (const direction of aimKeys.values()) {
          raising ||= direction === 1;
          lowering ||= direction === -1;
        }
        const degrees = physics.angle * 180 / Math.PI;
        const toolLimit = current?.config.tool && current.config.tool.maxAngle * 180 / Math.PI;
        const min = toolLimit === undefined ? minAimAngle : -toolLimit;
        const max = toolLimit ?? maxAimAngle;
        const base = Math.max(min, Math.min(max, degrees));
        const next = Math.max(min, Math.min(max, base + (Number(raising) - Number(lowering)) * aimSpeed * delta));
        if (next !== degrees) physics.setAim(next);
      }
    },
    cancel,
    dispose() { cancel(); abort.abort(); },
  };
}
