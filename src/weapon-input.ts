export interface WeaponInputPort {
  readonly canAim: boolean;
  readonly angle: number;
  readonly aimLimits: { minAimAngle: number; maxAimAngle: number };
  readonly instantFire: boolean;
  fire(): boolean;
  startCharge(): boolean;
  release(): void;
  cancel(): void;
  setAim(degrees: number): void;
}

const aimSpeed = 70; // Degrees per second, as in the reference controls.
type AimDirection = -1 | 1;
type FireSource = number | string;

export function bindWeaponInput(locked: () => boolean, desktopKeyboard: () => boolean, ownsWeapon = () => true) {
  const up = document.querySelector<HTMLButtonElement>('[data-aim="up"]')!;
  const down = document.querySelector<HTMLButtonElement>('[data-aim="down"]')!;
  const fire = document.querySelector<HTMLButtonElement>('#weapon-fire')!;
  const abort = new AbortController();
  const options = { signal: abort.signal };
  const aimPointers = new Map<number, AimDirection>();
  const aimKeys = new Map<string, AimDirection>();
  let physics: WeaponInputPort | undefined;
  let held: FireSource | undefined;
  let instant = false;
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
    if (ownsWeapon() || pointer !== undefined) physics?.cancel();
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
    if (!physics || locked() || held !== undefined || !physics.canAim) return false;
    const firesOnPress = physics.instantFire;
    if (!(firesOnPress ? physics.fire() : physics.startCharge())) return false;
    instant = firesOnPress;
    held = source;
    syncButtons();
    return true;
  }

  function release(source: FireSource) {
    if (held !== source) return;
    held = undefined;
    if (!instant) {
      if (locked()) physics?.cancel();
      else physics?.release();
    }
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
    if (event.defaultPrevented || !physics || locked() || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target;
    if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, select, textarea'))) return;
    const activation = event.code === 'Space' || event.code === 'Enter';
    const desktop = desktopKeyboard();
    const desktopFire = desktop && event.code === 'Space' &&
      !(target instanceof HTMLElement && target.closest('button, summary, a[href]'));
    if (desktopFire || (!desktop && event.code === 'KeyF') || (target === fire && activation)) {
      event.preventDefault();
      if (!event.repeat) press(event.code);
      return;
    }
    const direction = event.code === 'ArrowUp' || (desktop && event.code === 'KeyW') || (activation && target === up) ? 1
      : event.code === 'ArrowDown' || (desktop && event.code === 'KeyS') || (activation && target === down) ? -1 : undefined;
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
      const fireDisabled = blocked || !physics?.canAim;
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
        const degrees = physics.angle * 180 / Math.PI;
        const { minAimAngle, maxAimAngle } = physics.aimLimits;
        const next = Math.max(minAimAngle, Math.min(maxAimAngle, degrees + (Number(raising) - Number(lowering)) * aimSpeed * delta));
        if (next !== degrees) physics.setAim(next);
      }
    },
    cancel,
    dispose() { cancel(); abort.abort(); },
  };
}
