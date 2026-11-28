import type { Container } from 'pixi.js';
import type { DestructibleTerrain } from './destructible-terrain';

const radius = 36;
const tapSlop = 6;

export function terrainControls(world: Container, locked: () => boolean, showStatus: (message: string) => void) {
  const toggle = document.querySelector<HTMLInputElement>('#terrain-mode')!;
  const reset = document.querySelector<HTMLButtonElement>('#terrain-reset')!;
  let terrain: DestructibleTerrain | undefined;

  reset.onclick = () => {
    if (!terrain || locked()) return;
    terrain.reset();
    reset.disabled = true;
  };

  return {
    setTerrain(value: DestructibleTerrain) {
      terrain = value;
      toggle.disabled = false;
    },
    bind(canvas: HTMLCanvasElement) {
      const down = new Set<number>();
      let tap: { id: number; x: number; y: number } | undefined;

      canvas.addEventListener('pointerdown', (event) => {
        down.add(event.pointerId);
        tap = down.size === 1 && event.isPrimary && event.button === 0 &&
          toggle.checked && terrain && !locked()
          ? { id: event.pointerId, x: event.clientX, y: event.clientY }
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
        if (!origin || !toggle.checked || locked() || !terrain ||
          Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > tapSlop) return;

        const rect = canvas.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX >= rect.right ||
          event.clientY < rect.top || event.clientY >= rect.bottom) return;
        const point = world.toLocal({ x: event.clientX - rect.left, y: event.clientY - rect.top });
        try {
          if (terrain.cut(point.x, point.y, radius)) {
            reset.disabled = false;
          }
        } catch (error: unknown) {
          showStatus('Не удалось обновить геометрию грунта.');
          console.error(error);
        }
      });
    },
  };
}
