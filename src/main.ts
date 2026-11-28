import { AudioManager } from './audio-manager';
import { EffectsManager } from './effects-manager';
import type { EmitCue } from './presentation-cue';
import { BattleSession } from './battle-session';
import { Camera } from './camera';
import { bindCharacterInput } from './character-input';
import { Diagnostics } from './diagnostics';
import { DestructibleTerrain } from './destructible-terrain';
import { bindCameraInput } from './input';
import { createMap, createRenderer } from './renderer';
import { characterCounts, PhysicsWorld } from './physics-world';
import { terrainControls } from './terrain-input';
import { bindWeaponInput } from './weapon-input';
import { OrientationManager } from './platform/orientation-manager';
import { OrientationRoot } from './platform/orientation-root';
import { bindViewportRange } from './viewport-range';
import './style.css';

async function main() {
  const viewport = document.querySelector<HTMLElement>('#viewport')!;
  const shell = document.querySelector<HTMLElement>('#game-shell')!;
  let layoutChanged = () => {};
  const overlay = document.querySelector<HTMLElement>('#ui-overlay')!;
  const orientationRoot = new OrientationRoot();
  const orientation = new OrientationManager(shell, viewport, overlay, orientationRoot, () => layoutChanged());
  const mode = document.querySelector<HTMLSelectElement>('#app-mode')!;
  mode.value = 'sandbox';
  const restartBattle = document.querySelector<HTMLButtonElement>('#battle-restart')!;
  const panel = document.querySelector<HTMLDetailsElement>('#debug-panel')!;
  panel.open = matchMedia('(min-width: 850px) and (pointer: fine)').matches;
  const follow = document.querySelector<HTMLInputElement>('#camera-follow')!;
  const roster = document.querySelector<HTMLSelectElement>('#character-count')!;
  const activeCharacter = document.querySelector<HTMLSelectElement>('#active-character')!;
  const { world, backgroundLayer, resizeBackground, terrainLayer, mapWidth, mapHeight, meshStats } = await createMap();
  orientationRoot.mount(backgroundLayer, world);
  let renderer = await createRenderer(true);
  viewport.append(renderer.canvas);
  const camera = new Camera(world, mapWidth, mapHeight);
  const effects = new EffectsManager(world);
  const audio = new AudioManager();
  const presentationInput = new AbortController();
  const fxControl = document.querySelector<HTMLInputElement>('#effects-enabled')!;
  const shakeControl = document.querySelector<HTMLInputElement>('#shake-enabled')!;
  const soundControl = document.querySelector<HTMLInputElement>('#sound-enabled')!;
  const volume = document.querySelector<HTMLInputElement>('#sound-volume')!;
  const applyPresentationSettings = () => {
    effects.setEnabled(fxControl.checked);
    effects.setShake(shakeControl.checked);
    audio.setEnabled(soundControl.checked);
    audio.setVolume(volume.valueAsNumber);
  };
  for (const input of [fxControl, shakeControl, soundControl, volume]) {
    input.addEventListener('input', applyPresentationSettings, { signal: presentationInput.signal });
  }
  applyPresentationSettings();
  const unlockAudio = (event: Event) => { if (event.isTrusted) audio.unlock(); };
  const unlockOptions = { capture: true, signal: presentationInput.signal };
  document.addEventListener('pointerup', unlockAudio, unlockOptions);
  document.addEventListener('keydown', unlockAudio, unlockOptions);
  const emit: EmitCue = (cue) => {
    try { effects.receive(cue); } catch (error: unknown) { console.error(error); }
    try { audio.receive(cue); } catch (error: unknown) { console.error(error); }
  };
  let width = 0;
  let height = 0;
  let dpr = 2;
  let resizeCount = 0;
  let currentMode = orientation.mode;
  const canvasSizes = new WeakMap<typeof renderer, string>();

  function resizeCanvas(target: typeof renderer, resolution: number) {
    const { canvasWidth, canvasHeight } = orientation;
    const key = `${canvasWidth}/${canvasHeight}/${resolution}`;
    if (canvasSizes.get(target) === key) return false;
    target.resize(canvasWidth, canvasHeight, resolution);
    canvasSizes.set(target, key);
    resizeCount++;
    return true;
  }
  let changingRenderer = false;
  const antialiasEnabled = () => renderer.gl.getContextAttributes()?.antialias === true;

  let physics: PhysicsWorld | undefined;
  let battle: BattleSession | undefined;
  let disposed = false;
  const diagnostics = new Diagnostics(() => ({
    dpr,
    deviceDpr: window.devicePixelRatio,
    viewportWidth: width,
    viewportHeight: height,
    canvasWidth: renderer.canvas.width,
    canvasHeight: renderer.canvas.height,
    canvasCssWidth: orientation.canvasWidth,
    canvasCssHeight: orientation.canvasHeight,
    resizeCount,
    orientationMode: orientation.mode,
    orientationAngle: orientation.angle,
    antialias: antialiasEnabled(),
    ...meshStats,
  }), (progress) => camera.stress(progress), () => physics?.stats(), () => physics?.characterStats(), () => effects.stats(), () => orientation.describe());

  diagnostics.antialias.checked = antialiasEnabled();

  function resize() {
    const nextWidth = orientation.width;
    const nextHeight = orientation.height;
    const nextDpr = Number(diagnostics.dpr.value);
    if (!nextWidth || !nextHeight) return;
    const canvasChanged = resizeCanvas(renderer, nextDpr);
    const modeChanged = currentMode !== orientation.mode;
    if (nextWidth === width && nextHeight === height && !canvasChanged && !modeChanged) return;
    currentMode = orientation.mode;

    const initial = width === 0;
    const dimensionsChanged = nextWidth !== width || nextHeight !== height;
    width = nextWidth;
    height = nextHeight;
    dpr = nextDpr;

    if (dimensionsChanged) {
      resizeBackground(width, height);
      camera.resize(width, height, initial);
    }
    diagnostics.reset('Стресс-тест прерван из-за изменения размера экрана.');
  }

  diagnostics.dpr.onchange = resize;
  resize();
  const inputLocked = () => diagnostics.running || changingRenderer;
  let controlsReady = false;
  const characterInput = bindCharacterInput(() => inputLocked() || !controlsReady || battleLocked());
  const battleLocked = () => !!battle && !battle.canControl;
  const weaponInput = bindWeaponInput(() => inputLocked() || battleLocked());
  const controls = terrainControls(world, orientation, () => inputLocked() || !!battle, (message) => diagnostics.showStatus(message));

  function syncRoster(simulation: PhysicsWorld) {
    const { count, active } = simulation.characterStats();
    roster.value = String(count);
    activeCharacter.replaceChildren(...Array.from({ length: count }, (_, index) =>
      new Option(String(index + 1), String(index), false, index === active)));
    roster.disabled = false;
    activeCharacter.disabled = count < 2;
  }

  roster.onchange = () => {
    if (!physics || battle) return;
    const count = characterCounts.find((value) => value === Number(roster.value));
    if (!inputLocked() && count !== undefined) {
      characterInput.clear();
      weaponInput.cancel();
      physics.setCharacterCount(count);
    }
    syncRoster(physics);
  };
  activeCharacter.onchange = () => {
    if (!physics || battle) return;
    if (!inputLocked()) {
      characterInput.clear();
      weaponInput.cancel();
      physics.selectCharacter(Number(activeCharacter.value));
    }
    activeCharacter.value = String(physics.characterStats().active);
  };
  const rangeResets = ['#weapon-angle', '#sound-volume'].map((selector) =>
    bindViewportRange(document.querySelector<HTMLInputElement>(selector)!, orientation, presentationInput.signal));
  let cameraInput: ReturnType<typeof bindCameraInput> | undefined;
  let mapInput: ReturnType<typeof controls.bind> | undefined;
  function resetGestures() {
    cameraInput?.reset();
    mapInput?.reset();
    characterInput.clear();
    weaponInput.cancel();
    for (const reset of rangeResets) reset();
  }

  layoutChanged = () => {
    if (disposed) return;
    resetGestures();
    resize();
  };

  function changeMode(duel: boolean) {
    if (!physics) return;
    diagnostics.setSandbox(!duel);
    characterInput.clear();
    weaponInput.cancel();
    battle?.dispose();
    battle = undefined;
    effects.clear();
    audio.clear();
    document.body.dataset.mode = duel ? 'battle' : 'sandbox';
    if (duel) {
      panel.open = false;
      follow.checked = true;
      physics.setDebug(false);
      battle = new BattleSession(physics, world, inputLocked, emit);
    } else {
      physics.resetScenario(1);
      syncRoster(physics);
    }
    controls.resetTools();
    weaponInput.reset();
    orientation.bridge.setBattleActive(duel);
  }

  mode.onchange = () => changeMode(mode.value === 'battle');
  restartBattle.onclick = () => { if (battle && !changingRenderer) changeMode(true); };

  function bindCanvas(canvas: HTMLCanvasElement) {
    cameraInput?.dispose();
    mapInput?.dispose();
    cameraInput = bindCameraInput(canvas, camera, orientation, inputLocked, () => { follow.checked = false; });
    mapInput = controls.bind(canvas);
  }
  bindCanvas(renderer.canvas);
  orientation.bridge.ready();
  void DestructibleTerrain.load(world, terrainLayer, mapWidth, mapHeight)
    .then(async (terrain) => {
      if (disposed) return;
      controls.setTerrain(terrain);
      try {
        const simulation = await PhysicsWorld.load(world, terrain, mapWidth, mapHeight, emit);
        if (disposed) simulation.dispose();
        else {
          physics = simulation;
          controls.setPhysics(physics);
          weaponInput.enable(physics);
          syncRoster(physics);
          controlsReady = true;
          characterInput.setEnabled(true);
          follow.disabled = false;
          mode.disabled = false;
        }
      } catch (error: unknown) {
        diagnostics.showStatus('Не удалось загрузить Rapier2D.');
        console.error(error);
      }
    })
    .catch((error: unknown) => {
      diagnostics.showStatus('Не удалось загрузить модуль разрушения грунта.');
      console.error(error);
    });

  const getZoom = () => camera.zoom;
  let frameId = 0;
  let lastFrame: number | undefined;
  let wasBattleLocked = false;
  function render(now: number) {
    const delta = lastFrame === undefined ? 0 : (now - lastFrame) / 1000;
    lastFrame = now;
    const locked = battleLocked();
    if (locked !== wasBattleLocked) {
      if (locked) characterInput.clear();
      characterInput.setEnabled(!locked && controlsReady);
      wasBattleLocked = locked;
    }
    weaponInput.update();
    physics?.frame(now, characterInput.read);
    const target = physics?.weapon.projectiles.followTarget ?? physics?.character.view;
    if (target?.visible && follow.checked && !diagnostics.running) camera.follow(target.position, delta);
    effects.frame(delta);
    const shake = effects.offset;
    battle?.render(now, shake);
    orientation.bridge.setBattleActive(!!battle && !battle.finished);
    diagnostics.frame(now, getZoom);
    orientationRoot.shake(shake);
    renderer.render(orientationRoot);
    frameId = requestAnimationFrame(render);
  }
  function syncVisibility() {
    cancelAnimationFrame(frameId);
    physics?.resetClock();
    lastFrame = undefined;
    audio.setVisible(!document.hidden);
    if (document.hidden) {
      resetGestures();
      diagnostics.reset('Стресс-тест прерван из-за скрытия страницы.');
    } else if (!changingRenderer && !disposed) {
      frameId = requestAnimationFrame(render);
    }
  }

  diagnostics.antialias.onchange = async () => {
    const requested = diagnostics.antialias.checked;
    changingRenderer = true;
    diagnostics.setRendererChanging(true);
    cancelAnimationFrame(frameId);
    try {
      // WebGL context attributes are immutable. Reuse the prepared meshes in the new context.
      const next = await createRenderer(requested);
      if (next.gl.getContextAttributes()?.antialias !== requested) {
        next.destroy({ removeView: true });
        diagnostics.showStatus('Выбранный режим сглаживания недоступен в этом WebGL-контексте.');
        return;
      }
      resizeCanvas(next, dpr);
      const previous = renderer;
      orientationRoot.disableRenderGroup();
      renderer = next;
      previous.canvas.replaceWith(next.canvas);
      previous.destroy({ removeView: true });
      bindCanvas(next.canvas);
      diagnostics.showStatus(requested ? 'Сглаживание включено.' : 'Сглаживание выключено.');
    } catch (error: unknown) {
      diagnostics.showStatus('Не удалось переключить сглаживание.');
      console.error(error);
    } finally {
      diagnostics.antialias.checked = antialiasEnabled();
      diagnostics.reset('');
      diagnostics.setRendererChanging(false);
      changingRenderer = false;
      syncVisibility();
    }
  };

  window.addEventListener('pagehide', (event) => {
    if (event.persisted) return;
    disposed = true;
    characterInput.dispose();
    weaponInput.dispose();
    cancelAnimationFrame(frameId);
    battle?.dispose();
    physics?.dispose();
    resetGestures();
    cameraInput?.dispose();
    mapInput?.dispose();
    orientation.dispose();
    presentationInput.abort();
    effects.dispose();
    audio.dispose();
    physics = undefined;
  });
  document.addEventListener('visibilitychange', syncVisibility);
  syncVisibility();
}

void main().catch((error: unknown) => {
  document.querySelector('#metrics')!.textContent = 'Не удалось загрузить карту или запустить WebGL.';
  console.error(error);
});
