import type { CharacterCommand, Jump } from './character-controller';

type Action = 'left' | 'right' | Jump;

function keyAction(code: string): Action | undefined {
  switch (code) {
    case 'KeyA': case 'ArrowLeft': return 'left';
    case 'KeyD': case 'ArrowRight': return 'right';
    case 'Space': return 'jump';
    case 'KeyB': return 'backflip';
  }
}

export function bindCharacterInput(locked: () => boolean) {
  const keys = new Set<string>();
  const pointers = new Map<number, Action>();
  const buttons = document.querySelectorAll<HTMLButtonElement>('.hud-button[data-action]');
  const buttonKeys = new Map<string, Action>();
  let jump: Jump | undefined;
  const abort = new AbortController();
  const options = { signal: abort.signal };

  function press(action: Action) {
    if (action === 'jump' || action === 'backflip') jump = action;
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
  }

  for (const button of buttons) {
    const action = button.dataset.action as Action;
    button.addEventListener('pointerdown', (event) => {
      if (locked() || event.button !== 0) return;
      event.preventDefault();
      button.setPointerCapture(event.pointerId);
      pointers.set(event.pointerId, action);
      syncButtons();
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
      }, options);
    }
    button.addEventListener('keydown', (event) => {
      if ((action !== 'left' && action !== 'right') || (event.code !== 'Space' && event.code !== 'Enter')) return;
      event.preventDefault();
      if (event.repeat || locked()) return;
      buttonKeys.set(event.code, action);
      syncButtons();
    }, options);
    button.addEventListener('blur', () => {
      if (action !== 'left' && action !== 'right') return;
      buttonKeys.clear();
      syncButtons();
    }, options);
    button.addEventListener('click', (event) => {
      if (event.detail === 0 && !locked()) press(action);
    }, options);
  }

  window.addEventListener('keydown', (event) => {
    if (locked() || event.altKey || event.ctrlKey || event.metaKey) return;
    const target = event.target;
    if (target instanceof HTMLElement) {
      if (target.isContentEditable || target.closest('textarea, select, input:not([type=checkbox])')) return;
      if (event.code === 'Space' && target.closest('button, summary, input')) return;
    }
    const action = keyAction(event.code);
    if (!action || (event.repeat && !keys.has(event.code))) return;
    event.preventDefault();
    keys.add(event.code);
    if (!event.repeat) press(action);
  }, options);
  window.addEventListener('keyup', (event) => {
    keys.delete(event.code);
    if (buttonKeys.delete(event.code)) syncButtons();
  }, options);
  window.addEventListener('blur', clear, options);

  return {
    setEnabled(enabled: boolean) { for (const button of buttons) if (button.disabled === enabled) button.disabled = !enabled; },
    clear,
    read(): CharacterCommand {
      if (locked()) {
        jump = undefined;
        return { direction: 0 };
      }
      let left = false, right = false;
      for (const key of keys) {
        const action = keyAction(key);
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
      const input: CharacterCommand = { direction: left === right ? 0 : left ? -1 : 1, jump };
      jump = undefined;
      return input;
    },
    dispose() { clear(); abort.abort(); },
  };
}
