import { diagnostics, PerformanceDiagnostics } from './performance-diagnostics';
import { AudioManager } from './audio-manager';
import { EffectsManager } from './effects-manager';
import type { EmitCue } from './presentation-cue';
import type { BotDifficulty } from './battle/bot-config';
import { BattleSession } from './battle-session';
import { Camera } from './camera';
import { bindCharacterInput } from './character-input';
import { DestructibleTerrain } from './destructible-terrain';
import { bindCameraInput } from './input';
import { createMap, createRenderer } from './renderer';
import { characterCounts, PhysicsWorld } from './physics-world';
import { terrainControls } from './terrain-input';
import { bindWeaponInput } from './weapon-input';
import type { OrientationManager } from './platform/orientation-manager';
import { OrientationRoot } from './platform/orientation-root';
import { bindViewportRange } from './viewport-range';
import type { LanClient } from './network/lan-client';
import type { RemoteBattle } from './network/remote-battle';
import './style.css';
import './game-hud.css';

export function startMission(orientation: OrientationManager, difficulty: BotDifficulty, returnToMenu: () => void) {
  return startBattle(orientation, returnToMenu, difficulty);
}

export function startLanBattle(orientation: OrientationManager, network: LanClient, signal: AbortSignal, returnToMenu: () => void) {
  return startBattle(orientation, returnToMenu, undefined, { network, signal });
}

async function startBattle(orientation: OrientationManager, returnToMenu: () => void, difficulty?: BotDifficulty,
  lan?: { network: LanClient; signal: AbortSignal }) {
  const viewport = document.querySelector<HTMLElement>('#viewport')!;
  const orientationRoot = new OrientationRoot();
  const mode = document.querySelector<HTMLSelectElement>('#app-mode')!;
  mode.value = 'battle';
  const menuButton = document.querySelector<HTMLButtonElement>('#battle-menu')!;
  const restartBattle = document.querySelector<HTMLButtonElement>('#battle-restart')!;
  const panel = document.querySelector<HTMLDetailsElement>('#debug-panel')!;
  const follow = document.querySelector<HTMLInputElement>('#camera-follow')!;
  const roster = document.querySelector<HTMLSelectElement>('#character-count')!;
  const activeCharacter = document.querySelector<HTMLSelectElement>('#active-character')!;
  const map = await createMap();
  const { world, backgroundLayer, resizeBackground, terrainLayer, mapWidth, mapHeight } = map;
  orientationRoot.mount(backgroundLayer, world);
  const disposeMap = () => {
    orientationRoot.destroy({ children: true });
    map.dispose();
  };
  const renderer = await createRenderer(true).catch((error: unknown) => {
    disposeMap();
    throw error;
  });
  let terrain: DestructibleTerrain | undefined;
  let physics: PhysicsWorld | undefined;
  let remote: RemoteBattle | undefined;
  const effects = new EffectsManager(world);
  const audio = new AudioManager();
  const emit: EmitCue = (cue) => {
    if (!diagnostics?.effectsOff) {
      const start = diagnostics && performance.now();
      try { effects.receive(cue); } catch (error: unknown) { console.error(error); }
      if (start !== undefined) diagnostics?.record('effects', start);
    }
    try { audio.receive(cue); } catch (error: unknown) { console.error(error); }
  };
  try {
    terrain = await DestructibleTerrain.load(world, terrainLayer, mapWidth, mapHeight);
    if (import.meta.env.DEV && lan) {
      const { RemoteBattle } = await import('./network/remote-battle');
      remote = await RemoteBattle.load(lan.network, world, terrain, emit, lan.signal);
    } else {
      physics = await PhysicsWorld.load(world, terrain, mapWidth, mapHeight, emit);
    }
  } catch (error) {
    terrain?.dispose();
    effects.dispose();
    audio.dispose();
    disposeMap();
    renderer.destroy({ removeView: true });
    throw error;
  }
  viewport.append(renderer.canvas);
  const camera = new Camera(world, mapWidth, mapHeight);
  const presentationInput = new AbortController();
  const fxControl = document.querySelector<HTMLInputElement>('#effects-enabled')!;
  const shakeControl = document.querySelector<HTMLInputElement>('#shake-enabled')!;
  const soundControl = document.querySelector<HTMLInputElement>('#sound-enabled')!;
  const volume = document.querySelector<HTMLInputElement>('#sound-volume')!;
  const applyEffectsSettings = () => {
    const effectsOff = diagnostics?.effectsOff;
    effects.setEnabled(!effectsOff && fxControl.checked);
    effects.setShake(!effectsOff && shakeControl.checked);
  };
  const applyPresentationSettings = () => {
    applyEffectsSettings();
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
  let width = 0;
  let height = 0;
  let currentMode = orientation.mode;
  let rendererResizes = 0;
  const canvasSizes = new WeakMap<typeof renderer, string>();

  function resizeCanvas(target: typeof renderer, resolution: number) {
    const { canvasWidth, canvasHeight } = orientation;
    const key = `${canvasWidth}/${canvasHeight}/${resolution}`;
    if (canvasSizes.get(target) === key) return false;
    target.resize(canvasWidth, canvasHeight, resolution);
    rendererResizes++;
    canvasSizes.set(target, key);
    return true;
  }
  let battle: BattleSession | undefined;
  let disposed = false;
  function resize() {
    const nextWidth = orientation.width;
    const nextHeight = orientation.height;
    const nextDpr = 2;
    if (!nextWidth || !nextHeight) return;
    const canvasChanged = resizeCanvas(renderer, nextDpr);
    const modeChanged = currentMode !== orientation.mode;
    if (nextWidth === width && nextHeight === height && !canvasChanged && !modeChanged) return;
    currentMode = orientation.mode;

    const initial = width === 0;
    const dimensionsChanged = nextWidth !== width || nextHeight !== height;
    width = nextWidth;
    height = nextHeight;

    if (dimensionsChanged) {
      resizeBackground(width, height);
      camera.resize(width, height, initial);
    }
    diagnostics?.reset();
  }

  resize();
  const inputLocked = () => disposed;
  const controlsLocked = () => inputLocked() || (!physics && !remote);
  const session = () => remote ?? battle;
  const movementLocked = () => controlsLocked() || !(session()?.canMove ?? !physics?.weapon.projectiles.count);
  const weaponLocked = () => controlsLocked() || !(session()?.canControl ?? !physics?.weapon.projectiles.count);
  const characterInput = bindCharacterInput(movementLocked);
  const weaponInput = bindWeaponInput(weaponLocked, () => !battle?.botTurn);
  const controls = terrainControls(world, orientation, () => inputLocked() || !!(remote ?? battle), (message) => console.warn(message));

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
  const resetVolume = bindViewportRange(volume, orientation, presentationInput.signal);
  let cameraInput: ReturnType<typeof bindCameraInput> | undefined;
  let mapInput: ReturnType<typeof controls.bind> | undefined;
  function resetGestures() {
    cameraInput?.reset();
    mapInput?.reset();
    characterInput.clear();
    weaponInput.cancel();
    remote?.stopInput();
    resetVolume();
  }

  orientation.setScene(orientationRoot, () => {
    if (disposed) return;
    resetGestures();
    resize();
  });

  function changeMode(duel: boolean) {
    if (!physics) return;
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
      battle = new BattleSession(physics, world, inputLocked, emit, difficulty);
    } else {
      physics.resetScenario(1);
      syncRoster(physics);
    }
    controls.resetTools();
    orientation.bridge.setBattleActive(duel);
  }

  mode.onchange = () => changeMode(mode.value === 'battle');
  restartBattle.onclick = () => { if (battle?.finished && !disposed) changeMode(true); };

  function bindCanvas(canvas: HTMLCanvasElement) {
    cameraInput?.dispose();
    mapInput?.dispose();
    cameraInput = bindCameraInput(canvas, camera, orientation, inputLocked, () => { follow.checked = false; });
    mapInput = controls.bind(canvas);
  }
  bindCanvas(renderer.canvas);
  const local = physics;
  if (local) {
    controls.setTerrain(terrain);
    controls.setPhysics(local);
    local.weapon.aim.setDegrees(12);
    weaponInput.enable({
      get angle() { return local.weapon.aim.angle; },
      get power() { return local.weapon.power; },
      get canAim() { return local.character.canAim; },
      startCharge: () => local.command({ type: 'CHARGE' }) && local.weapon.hold(local.character),
      release: () => local.weapon.release(),
      cancel: () => local.weapon.cancel(),
      setAim: (degrees) => {
        if (local.command({ type: 'AIM', angle: degrees * Math.PI / 180 })) local.weapon.aim.setDegrees(degrees);
      },
    });
  }
  if (remote) {
    weaponInput.enable(remote);
    remote.bindInput(characterInput.read, () => {
      characterInput.clear();
      weaponInput.cancel();
    });
  }
  follow.disabled = false;
  mode.disabled = !!remote;
  restartBattle.hidden = !!remote;

  const fps = document.querySelector<HTMLButtonElement>('#fps')!;
  const performancePanel = new PerformanceDiagnostics(renderer, orientationRoot, !!remote, applyEffectsSettings,
    orientation, () => rendererResizes);
  fps.hidden = false;
  let fpsStart: number | undefined;
  let fpsFrames = 0;
  let frameId = 0;
  let lastFrame: number | undefined;
  let wasMovementLocked = true;
  function render(now: number) {
    const sample = diagnostics;
    const frameStart = sample && performance.now();
    const delta = lastFrame === undefined ? 0 : (now - lastFrame) / 1000;
    lastFrame = now;
    weaponInput.update(Math.min(delta, 0.1));
    physics?.frame(now, characterInput.read);
    const locked = movementLocked();
    if (locked !== wasMovementLocked) {
      if (locked) characterInput.clear();
      characterInput.setEnabled(!locked);
      wasMovementLocked = locked;
    }
    const actor = physics?.character.view;
    const target = remote
      ? remote.renderScene(now, Math.min(delta, 0.1))
      : battle?.retreating ? actor : physics?.followTarget ?? actor;
    if (target?.visible && follow.checked && !sample?.cameraOff) {
      const start = sample && performance.now();
      camera.follow(target.position, delta);
      if (start !== undefined) sample?.record('camera', start);
    }
    if (!sample?.effectsOff) {
      const start = sample && performance.now();
      effects.frame(delta);
      if (start !== undefined) sample?.record('effects', start);
    }
    const shake = effects.offset;
    battle?.render(now, shake);
    remote?.renderHud(now, shake);
    const current = session();
    orientation.bridge.setBattleActive(!!current && !current.finished);
    if (fpsStart === undefined) fpsStart = now;
    else fpsFrames++;
    const elapsed = now - fpsStart;
    if (elapsed >= 500) {
      const text = `FPS: ${Math.round(fpsFrames * 1000 / elapsed)}`;
      if (fps.textContent !== text) fps.textContent = text;
      fpsStart = now;
      fpsFrames = 0;
    }
    orientationRoot.shake(shake);
    const renderStart = sample && performance.now();
    renderer.render(orientationRoot);
    if (sample && renderStart !== undefined && frameStart !== undefined) {
      sample.record('pixi', renderStart);
      sample.frame(now, delta * 1000, frameStart);
    }
    frameId = requestAnimationFrame(render);
  }
  function syncVisibility() {
    cancelAnimationFrame(frameId);
    physics?.resetClock();
    diagnostics?.reset();
    lastFrame = undefined;
    fpsStart = undefined;
    fpsFrames = 0;
    audio.setVisible(!document.hidden);
    if (document.hidden) {
      resetGestures();
    } else if (!disposed) {
      frameId = requestAnimationFrame(render);
    }
  }

  function dispose(preserve = false) {
    if (disposed) return;
    disposed = true;
    cancelAnimationFrame(frameId);
    resetGestures();
    characterInput.dispose();
    weaponInput.dispose();
    battle?.dispose();
    battle = undefined;
    remote?.dispose(preserve);
    remote = undefined;
    physics?.dispose();
    physics = undefined;
    cameraInput?.dispose();
    mapInput?.dispose();
    orientation.setScene(null, () => {});
    orientation.bridge.setBattleActive(false);
    presentationInput.abort();
    performancePanel.dispose();
    fps.hidden = true;
    effects.dispose();
    audio.dispose();
    terrain?.dispose();
    disposeMap();
    renderer.destroy({ removeView: true });
    menuButton.onclick = restartBattle.onclick = mode.onchange = roster.onchange = activeCharacter.onchange = null;
    restartBattle.hidden = false;
    delete document.body.dataset.mode;
  }

  menuButton.onclick = () => {
    if (!(remote ?? battle)?.finished) return;
    dispose();
    returnToMenu();
  };
  window.addEventListener('pagehide', (event) => {
    if (!event.persisted) dispose(true);
  }, { signal: presentationInput.signal });
  window.addEventListener('blur', resetGestures, { signal: presentationInput.signal });
  document.addEventListener('visibilitychange', syncVisibility, { signal: presentationInput.signal });
  try {
    if (remote) {
      panel.open = false;
      follow.checked = true;
      document.body.dataset.mode = 'battle';
      orientation.bridge.setBattleActive(!remote.finished);
    } else {
      changeMode(true);
    }
  } catch (error) {
    dispose();
    throw error;
  }
  syncVisibility();
}
