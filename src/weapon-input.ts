import type { PhysicsWorld } from './physics-world';
import { weapons } from './weapon-config';

export function bindWeaponInput(locked: () => boolean) {
  const select = document.querySelector<HTMLSelectElement>('#weapon-select')!;
  const elevation = document.querySelector<HTMLInputElement>('#weapon-angle')!;
  const direction = document.querySelector<HTMLButtonElement>('#weapon-facing')!;
  const fire = document.querySelector<HTMLButtonElement>('#weapon-fire')!;
  const power = document.querySelector<HTMLProgressElement>('#weapon-power')!;
  const abort = new AbortController();
  const options = { signal: abort.signal };
  const choices = Object.entries(weapons);
  let physics: PhysicsWorld | undefined;
  let held: number | 'key' | undefined;

  for (const [key, config] of choices) select.add(new Option(config.label, key));

  function cancel() {
    const pointer = held;
    held = undefined;
    if (typeof pointer === 'number' && fire.hasPointerCapture(pointer)) fire.releasePointerCapture(pointer);
    physics?.weapon.cancel();
  }

  function choose() {
    cancel();
    if (physics && !physics.command({ type: 'EQUIP', weapon: select.value })) return;
    physics?.weapon.select(select.value);
    const disabled = !select.value;
    elevation.disabled = direction.disabled = fire.disabled = disabled;
  }

  function press(source: number | 'key') {
    if (!physics || !select.value || locked() || held !== undefined) return;
    if (!physics.command({ type: 'CHARGE' })) return;
    held = source;
    physics.weapon.hold(physics.character);
    return true;
  }

  function release(source: number | 'key') {
    if (held !== source) return;
    held = undefined;
    if (locked()) physics?.weapon.cancel();
    else physics?.weapon.release();
  }

  select.addEventListener('change', choose, options);
  function aim() {
    if (!locked() && physics?.command({ type: 'AIM', angle: elevation.valueAsNumber * Math.PI / 180 })) {
      physics.weapon.aim.setDegrees(elevation.valueAsNumber);
    }
  }
  elevation.addEventListener('input', aim, options);
  direction.addEventListener('click', () => {
    if (!physics || locked()) return;
    const facing = physics.character.facing === 1 ? -1 : 1;
    if (physics.command({ type: 'FACE', direction: facing })) physics.character.face(facing);
  }, options);
  fire.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || locked()) return;
    event.preventDefault();
    if (press(event.pointerId)) fire.setPointerCapture(event.pointerId);
  }, options);
  fire.addEventListener('pointerup', (event) => release(event.pointerId), options);
  for (const type of ['pointercancel', 'lostpointercapture'] as const) {
    fire.addEventListener(type, (event) => { if (held === event.pointerId) cancel(); }, options);
  }

  window.addEventListener('keydown', (event) => {
    if (!physics || locked() || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target;
    if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, select, textarea'))) return;
    const key = /^Digit([1-9])$/.exec(event.code);
    if (key && choices[Number(key[1]) - 1]) {
      if (!event.repeat) {
        select.value = choices[Number(key[1]) - 1][0];
        choose();
      }
    } else if (select.value && (event.code === 'ArrowUp' || event.code === 'ArrowDown')) {
      event.preventDefault();
      elevation.valueAsNumber += event.code === 'ArrowUp' ? 3 : -3;
      aim();
    } else if (event.code === 'KeyF' || (target === fire && (event.code === 'Space' || event.code === 'Enter'))) {
      if (!select.value) return;
      event.preventDefault();
      if (!event.repeat) press('key');
    }
  }, options);
  window.addEventListener('keyup', (event) => {
    if (event.code === 'KeyF' || (event.target === fire && (event.code === 'Space' || event.code === 'Enter'))) {
      release('key');
    }
  }, options);
  window.addEventListener('blur', cancel, options);

  return {
    enable(value: PhysicsWorld) {
      physics = value;
      select.disabled = false;
      value.weapon.aim.setDegrees(elevation.valueAsNumber);
      choose();
    },
    reset() {
      cancel();
      select.value = '';
      elevation.disabled = direction.disabled = fire.disabled = true;
      if (physics) physics.weapon.aim.setDegrees(elevation.valueAsNumber);
    },
    update() {
      const blocked = !physics || locked();
      if (blocked) cancel();
      select.disabled = blocked;
      elevation.disabled = direction.disabled = fire.disabled = blocked || !select.value;
      const value = physics?.weapon.power ?? 0;
      if (power.value !== value) power.value = value;
    },
    cancel,
    dispose() { cancel(); abort.abort(); },
  };
}
