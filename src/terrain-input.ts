import type { Container } from 'pixi.js';
import type { DestructibleTerrain } from './destructible-terrain';
import type { PhysicsWorld, TestShape } from './physics-world';

const radius = 36;
const tapSlop = 6;

export function terrainControls(world: Container, locked: () => boolean, showStatus: (message: string) => void) {
  const toggle = document.querySelector<HTMLInputElement>('#terrain-mode')!;
  const reset = document.querySelector<HTMLButtonElement>('#terrain-reset')!;
  const shape = document.querySelector<HTMLSelectElement>('#body-mode')!;
  const debug = document.querySelector<HTMLInputElement>('#physics-debug')!;
  const clear = document.querySelector<HTMLButtonElement>('#bodies-clear')!;
  let terrain: DestructibleTerrain | undefined;
  let physics: PhysicsWorld | undefined;

  const mode = () => toggle.checked ? 'cut' : shape.value as TestShape | '';
  toggle.onchange = () => { if (toggle.checked) shape.value = ''; };
  shape.onchange = () => { if (shape.value) toggle.checked = false; };
  debug.onchange = () => { if (!locked()) physics?.setDebug(debug.checked); };
  clear.onclick = () => { if (!locked()) physics?.clearBodies(); };

  reset.onclick = () => {
    if (!terrain || locked()) return;
    terrain.reset();
    reset.disabled = true;
  };

  return {
    resetTools() {
      toggle.checked = false;
      reset.disabled = true;
      shape.value = '';
      debug.checked = false;
      physics?.setDebug(false);
    },
    setTerrain(value: DestructibleTerrain) {
      terrain = value;
      toggle.disabled = false;
    },
    setPhysics(value: PhysicsWorld) {
      physics = value;
      shape.disabled = false;
      debug.disabled = false;
      clear.disabled = false;
    },
    bind(canvas: HTMLCanvasElement) {
      const down = new Set<number>();
      let tap: { id: number; x: number; y: number; action: Exclude<ReturnType<typeof mode>, ''> } | undefined;

      canvas.addEventListener('pointerdown', (event) => {
        down.add(event.pointerId);
        const action = mode();
        tap = down.size === 1 && event.isPrimary && event.button === 0 &&
          action && (action === 'cut' ? terrain : physics) && !locked()
          ? { id: event.pointerId, x: event.clientX, y: event.clientY, action }
          : undefined;
      });
      canvas.addEventListener('pointermove', (event) => {
        if (tap?.id === event.pointerId && Math.hypot(event.clientX - tap.x, event.clientY - tap.y) > tapSlop) {
          tap = undefined;
        }
      });
      const cancel = (event: PointerEvent) => {
        down.delete(event.pointerId);
        if (tap?.id === event.pointerId) tap = undefined;
      };
      canvas.addEventListener('pointercancel', cancel);
      canvas.addEventListener('lostpointercapture', cancel);
      canvas.addEventListener('pointerleave', cancel);

      canvas.addEventListener('pointerup', (event) => {
        const origin = tap?.id === event.pointerId ? tap : undefined;
        cancel(event);
        if (!origin || origin.action !== mode() || locked() ||
          Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > tapSlop) return;

        const rect = canvas.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX >= rect.right ||
          event.clientY < rect.top || event.clientY >= rect.bottom) return;
        const point = world.toLocal({ x: event.clientX - rect.left, y: event.clientY - rect.top });
        try {
          if (origin.action === 'cut') {
            if (terrain?.cut(point.x, point.y, radius)) reset.disabled = false;
          } else {
            const message = physics?.spawn(origin.action, point.x, point.y);
            if (message) showStatus(message);
          }
        } catch (error: unknown) {
          showStatus('Не удалось применить действие на карте.');
          console.error(error);
        }
      });
    },
  };
}
