import { minAimAngle, maxAimAngle } from './weapon-config';
import type { PhysicsWorld } from './physics-world';

const aimSpeed = 70; // Degrees per second, as in the reference controls.
type AimDirection = -1 | 1;
type FireSource = number | string;

export function bindWeaponInput(locked: () => boolean, ownsWeapon = () => true) {
  const up = document.querySelector<HTMLButtonElement>('[data-aim="up"]')!;
  const down = document.querySelector<HTMLButtonElement>('[data-aim="down"]')!;
  const fire = document.querySelector<HTMLButtonElement>('#weapon-fire')!;
  const power = document.querySelector<HTMLProgressElement>('#weapon-power')!;
  const abort = new AbortController();
  const options = { signal: abort.signal };
  const aimPointers = new Map<number, AimDirection>();
  const aimKeys = new Map<string, AimDirection>();
  let physics: PhysicsWorld | undefined;
  let held: FireSource | undefined;
  let wasBlocked = true;

  function syncButtons() {
    up.classList.toggle('held', [...aimPointers.values(), ...aimKeys.values()].includes(1));
    down.classList.toggle('held', [...aimPointers.values(), ...aimKeys.values()].includes(-1));
    fire.classList.toggle('held', held !== undefined);
  }

  function cancelFire() {
    const pointer = held;
    held = undefined;
    if (typeof pointer === 'number' && fire.hasPointerCapture(pointer)) fire.releasePointerCapture(pointer);
    if (ownsWeapon() || pointer !== undefined) physics?.weapon.cancel();
    syncButtons();
  }

  function cancel() {
    const pointers = [...aimPointers];
    aimPointers.clear();
    aimKeys.clear();
    for (const [id, direction] of pointers) {
      const button = direction === 1 ? up : down;
      if (button.hasPointerCapture(id)) button.releasePointerCapture(id);
    }
    cancelFire();
  }

  function press(source: FireSource) {
    if (!physics || locked() || held !== undefined || !physics.character.canAim) return false;
    if (!physics.command({ type: 'CHARGE' }) || !physics.weapon.hold(physics.character)) return false;
    held = source;
    syncButtons();
    return true;
  }

  function release(source: FireSource) {
    if (held !== source) return;
    held = undefined;
    if (locked()) physics?.weapon.cancel();
    else physics?.weapon.release();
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
    enable(value: PhysicsWorld) {
      physics = value;
      physics.weapon.aim.setDegrees(12);
    },
    update(delta: number) {
      const blocked = !physics || locked();
      if (blocked !== wasBlocked) {
        wasBlocked = blocked;
        if (blocked) cancel();
        up.disabled = down.disabled = blocked;
      }
      const fireDisabled = blocked || !physics?.character.canAim;
      if (fire.disabled !== fireDisabled) {
        fire.disabled = fireDisabled;
        if (fireDisabled && held !== undefined) cancelFire();
      }
      if (physics && !fireDisabled && delta > 0 && (aimPointers.size || aimKeys.size)) {
        let raising = false, lowering = false;
        for (const direction of aimPointers.values()) {
          raising ||= direction === 1;
          lowering ||= direction === -1;
        }
        for (const direction of aimKeys.values()) {
          raising ||= direction === 1;
          lowering ||= direction === -1;
        }
        const degrees = physics.weapon.aim.angle * 180 / Math.PI;
        const next = Math.max(minAimAngle, Math.min(maxAimAngle, degrees + (Number(raising) - Number(lowering)) * aimSpeed * delta));
        if (next !== degrees && physics.command({ type: 'AIM', angle: next * Math.PI / 180 })) {
          physics.weapon.aim.setDegrees(next);
        }
      }
      const value = physics?.weapon.power ?? 0;
      if (power.value !== value) power.value = value;
    },
    cancel,
    dispose() { cancel(); abort.abort(); },
  };
}
