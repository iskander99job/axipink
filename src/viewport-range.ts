import type { OrientationManager } from './platform/orientation-manager';

// The native keyboard action remains available. Pointer input uses the same
// viewport space as the camera, including when the slider is physically vertical.
export function bindViewportRange(input: HTMLInputElement, orientation: OrientationManager, signal: AbortSignal) {
  const options = { signal };
  let pointer: number | undefined;

  function update(event: PointerEvent) {
    const rect = input.getBoundingClientRect();
    const first = orientation.screenToViewport({ clientX: rect.left, clientY: rect.top });
    const last = orientation.screenToViewport({ clientX: rect.right, clientY: rect.bottom });
    const local = orientation.screenToViewport(event);
    const width = last.x - first.x;
    if (width <= 0) return;
    const padding = Math.min(7, width / 4);
    const fraction = Math.min(1, Math.max(0, (local.x - first.x - padding) / (width - padding * 2)));
    const min = Number(input.min), max = Number(input.max);
    const previous = input.valueAsNumber;
    input.valueAsNumber = min + (max - min) * fraction;
    if (previous !== input.valueAsNumber) input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function reset() {
    const id = pointer;
    pointer = undefined;
    if (id !== undefined && input.hasPointerCapture(id)) input.releasePointerCapture(id);
  }

  input.addEventListener('pointerdown', (event) => {
    if (input.disabled || pointer !== undefined || event.button !== 0) return;
    event.preventDefault();
    input.focus({ preventScroll: true });
    pointer = event.pointerId;
    input.setPointerCapture(pointer);
    update(event);
  }, options);
  input.addEventListener('pointermove', (event) => {
    if (pointer === event.pointerId && !input.disabled) update(event);
  }, options);
  input.addEventListener('pointerup', (event) => {
    if (pointer !== event.pointerId) return;
    if (!input.disabled) update(event);
    reset();
  }, options);
  for (const name of ['pointercancel', 'lostpointercapture'] as const) {
    input.addEventListener(name, (event) => {
      if (pointer === event.pointerId) reset();
    }, options);
  }
  return reset;
}
