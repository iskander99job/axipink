import type { OrientationManager } from './platform/orientation-manager';
import type { Camera, Point } from './camera';

const midpoint = (a: Point, b: Point): Point => ({
  x: (a.x + b.x) / 2,
  y: (a.y + b.y) / 2,
});
const span = (a: Point, b: Point) => Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));

export function bindCameraInput(canvas: HTMLCanvasElement, camera: Camera, orientation: OrientationManager,
  locked: () => boolean, onManualMove: () => void) {
  const pointers = new Map<number, Point>();
  const abort = new AbortController();
  const options = { signal: abort.signal };
  const position = (event: MouseEvent): Point => orientation.screenToViewport(event);
  function reset() {
    const ids = [...pointers.keys()];
    pointers.clear();
    for (const id of ids) if (canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
  }

  canvas.addEventListener('pointerdown', (event) => {
    if (locked() || pointers.size >= 2 || event.button !== 0) return;
    canvas.setPointerCapture(event.pointerId);
    pointers.set(event.pointerId, position(event));
  }, options);

  canvas.addEventListener('pointermove', (event) => {
    const previous = pointers.get(event.pointerId);
    if (!previous) return;
    const next = position(event);
    pointers.set(event.pointerId, next);
    if (locked() || (previous.x === next.x && previous.y === next.y)) return;
    onManualMove();

    let other: Point | undefined;
    for (const [id, point] of pointers) {
      if (id !== event.pointerId) other = point;
    }
    if (other) {
      camera.gesture(midpoint(previous, other), midpoint(next, other),
        span(next, other) / span(previous, other));
    } else {
      camera.gesture(previous, next);
    }
  }, options);

  const remove = (event: PointerEvent) => { pointers.delete(event.pointerId); };
  canvas.addEventListener('pointerup', remove, options);
  canvas.addEventListener('pointercancel', remove, options);
  canvas.addEventListener('lostpointercapture', remove, options);

  canvas.addEventListener('wheel', (event) => {
    event.preventDefault();
    if (locked()) return;
    const point = position(event);
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.clientHeight : 1;
    const delta = Math.max(-500, Math.min(500, event.deltaY * unit));
    if (delta === 0) return;
    onManualMove();
    camera.gesture(point, point, Math.exp(-delta * 0.002));
  }, { ...options, passive: false });

  return { reset, dispose() { reset(); abort.abort(); } };
}
