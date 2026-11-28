import { Camera } from './camera';
import { Diagnostics } from './diagnostics';
import { bindCameraInput } from './input';
import { createRenderer } from './renderer';
import './style.css';

async function main() {
  const viewport = document.querySelector<HTMLElement>('#viewport')!;
  const { renderer, stage, world, mapWidth, mapHeight } = await createRenderer(viewport);
  const camera = new Camera(world, mapWidth, mapHeight);
  let width = 0;
  let height = 0;
  let dpr = 1;

  const diagnostics = new Diagnostics(() => ({
    dpr,
    deviceDpr: window.devicePixelRatio,
    viewportWidth: width,
    viewportHeight: height,
  }), (progress) => camera.stress(progress));

  function resize() {
    const nextWidth = viewport.clientWidth;
    const nextHeight = viewport.clientHeight;
    const nextDpr = Number(diagnostics.dpr.value);
    if (!nextWidth || !nextHeight) return;
    if (nextWidth === width && nextHeight === height && nextDpr === dpr) return;

    const initial = width === 0;
    const dimensionsChanged = nextWidth !== width || nextHeight !== height;
    width = nextWidth;
    height = nextHeight;
    dpr = nextDpr;

    renderer.resize(width, height, dpr);
    if (dimensionsChanged) camera.resize(width, height, initial);
    diagnostics.reset('Стресс-тест прерван из-за изменения размера экрана.');
  }

  new ResizeObserver(resize).observe(viewport);
  diagnostics.dpr.onchange = resize;
  resize();
  bindCameraInput(renderer.canvas, camera, () => diagnostics.running);

  const getZoom = () => camera.zoom;
  let frameId: number;
  function render(now: number) {
    diagnostics.frame(now, dpr, getZoom);
    renderer.render(stage);
    frameId = requestAnimationFrame(render);
  }
  function syncVisibility() {
    cancelAnimationFrame(frameId);
    if (document.hidden) {
      diagnostics.reset('Стресс-тест прерван из-за скрытия страницы.');
    } else {
      frameId = requestAnimationFrame(render);
    }
  }
  document.addEventListener('visibilitychange', syncVisibility);
  syncVisibility();
}

void main().catch((error: unknown) => {
  document.querySelector('#metrics')!.textContent = 'Не удалось загрузить карту или запустить WebGL.';
  console.error(error);
});
