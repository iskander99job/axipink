import type { CharacterCommand, Jump } from './character-controller';

type Action = 'left' | 'right' | Jump;

function keyAction(code: string, desktop: boolean): Action | undefined {
  switch (code) {
    case 'KeyA': case 'ArrowLeft': return 'left';
    case 'KeyD': case 'ArrowRight': return 'right';
    case 'Enter': return desktop ? 'jump' : undefined;
    case 'Backspace': return desktop ? 'backflip' : undefined;
    case 'Space': return desktop ? undefined : 'jump';
    case 'KeyB': return desktop ? undefined : 'backflip';
  }
}

export function bindCharacterInput(locked: () => boolean, desktopKeyboard: () => boolean, onChange?: (input: CharacterCommand) => void) {
  const keys = new Set<string>();
  const pointers = new Map<number, Action>();
  const buttons = document.querySelectorAll<HTMLElement>('.hud-button[data-action]');
  const buttonKeys = new Map<string, Action>();
  let jump: Jump | undefined;
  let direction: CharacterCommand['direction'] = 0;
  const abort = new AbortController();
  const options = { signal: abort.signal };

  function press(action: Action) {
    if (action !== 'jump' && action !== 'backflip') return;
    if (onChange) publish(action);
    else jump = action;
  }

  function readDirection(): CharacterCommand['direction'] {
    let left = false, right = false;
    const desktop = desktopKeyboard();
    for (const key of keys) {
      const action = keyAction(key, desktop);
      left ||= action === 'left';
      right ||= action === 'right';
    }
    for (const action of buttonKeys.values()) {
      left ||= action === 'left';
      right ||= action === 'right';
    }
    for (const action of pointers.values()) {
      left ||= action === 'left';
      right ||= action === 'right';
    }
    return left === right ? 0 : left ? -1 : 1;
  }

  function publish(action?: Jump) {
    if (!onChange) return;
    const next = locked() ? 0 : readDirection();
    if (next === direction && !action) return;
    direction = next;
    onChange({ direction, jump: action });
  }

  function syncButtons() {
    for (const button of buttons) {
      const action = button.dataset.action;
      let pressed = false;
      for (const active of pointers.values()) if (active === action) pressed = true;
      for (const active of buttonKeys.values()) if (active === action) pressed = true;
      button.classList.toggle('held', pressed);
    }
  }

  function clear() {
    keys.clear();
    buttonKeys.clear();
    const held = [...pointers.keys()];
    pointers.clear();
    for (const id of held) {
      for (const button of buttons) if (button.hasPointerCapture(id)) button.releasePointerCapture(id);
    }
    jump = undefined;
    syncButtons();
    publish();
  }

  for (const button of buttons) {
    const action = button.dataset.action as Action;
    button.addEventListener('pointerdown', (event) => {
      if (locked() || button.matches(':disabled, [aria-disabled="true"]') || event.button !== 0 || (onChange && pointers.has(event.pointerId))) return;
      event.preventDefault();
      button.setPointerCapture(event.pointerId);
      pointers.set(event.pointerId, action);
      syncButtons();
      publish();
    }, options);
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
      button.addEventListener(type, (event) => {
        if (!pointers.delete(event.pointerId)) return;
        if (type === 'pointerup' && !locked() && (action === 'jump' || action === 'backflip')) {
          const bounds = button.getBoundingClientRect();
          if (event.clientX >= bounds.left && event.clientX <= bounds.right &&
              event.clientY >= bounds.top && event.clientY <= bounds.bottom) press(action);
        }
        syncButtons();
        publish();
      }, options);
    }
    button.addEventListener('keydown', (event) => {
      if (event.code !== 'Space' && event.code !== 'Enter') return;
      const movement = action === 'left' || action === 'right';
      if (!movement && !onChange) return;
      event.preventDefault();
      if (event.repeat || locked() || (onChange && buttonKeys.has(event.code))) return;
      buttonKeys.set(event.code, action);
      if (!movement) press(action);
      syncButtons();
      publish();
    }, options);
    button.addEventListener('blur', () => {
      if (!onChange && action !== 'left' && action !== 'right') return;
      buttonKeys.clear();
      syncButtons();
      publish();
    }, options);
    button.addEventListener('click', (event) => {
      if (event.detail === 0 && !locked()) press(action);
    }, options);
  }

  window.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || locked() || event.altKey || event.ctrlKey || event.metaKey) return;
    const target = event.target;
    if (target instanceof HTMLElement) {
      if (target.isContentEditable || target.closest('textarea, select, input:not([type=checkbox])')) return;
      if ((event.code === 'Space' || event.code === 'Enter') && target.closest('button, summary, input, a[href]')) return;
    }
    const action = keyAction(event.code, desktopKeyboard());
    if (!action || (event.repeat && !keys.has(event.code))) return;
    event.preventDefault();
    const alreadyHeld = keys.has(event.code);
    keys.add(event.code);
    if (!event.repeat && (!onChange || !alreadyHeld)) press(action);
    if (!alreadyHeld && (action === 'left' || action === 'right')) publish();
  }, options);
  window.addEventListener('keyup', (event) => {
    const released = keys.delete(event.code);
    const buttonReleased = buttonKeys.delete(event.code);
    if (buttonReleased) syncButtons();
    if (released || buttonReleased) publish();
  }, options);
  window.addEventListener('blur', clear, options);

  return {
    setEnabled(enabled: boolean) {
      for (const button of buttons) {
        if (button instanceof HTMLButtonElement) {
          if (button.disabled === enabled) button.disabled = !enabled;
        } else if (button.getAttribute('aria-disabled') !== String(!enabled)) {
          button.setAttribute('aria-disabled', String(!enabled));
          button.tabIndex = enabled ? 0 : -1;
        }
      }
    },
    clear,
    read(): CharacterCommand {
      if (locked()) {
        jump = undefined;
        return { direction: 0 };
      }
      const input: CharacterCommand = { direction: readDirection(), jump };
      jump = undefined;
      return input;
    },
    dispose() { clear(); abort.abort(); },
  };
}
