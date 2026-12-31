import type { ClaimMissionReward } from '../shared/game/battle/mission-rewards';
import type { BattleInventoryItem } from '../shared/game/weapons/weapon-inventory';
import { availableWeaponConfigs } from '../shared/game/weapons/weapon-config';
import { starterFighter } from './network/fighters-api';
import { BattleCharacterArt } from './character-renderer';
import { loadRapier } from './client-rapier';
import { createWeaponArt, loadWeaponArt } from './weapon-art';
import { AudioManager } from './audio-manager';
import { EffectsManager } from './effects-manager';
import type { EmitCue } from '../shared/game/battle/presentation-cue';
import { rollBotMaxHp, type BotDifficulty } from '../shared/game/battle/bot-config';
import { duelConfig } from '../shared/game/battle/battle-config';
import { BattleSession, prepareMissionArsenal, type MissionParameters, type MissionPlayerProfile } from './battle-session';
import { Camera } from './camera';
import { bindCharacterInput } from './character-input';
import { DestructibleTerrain } from './destructible-terrain';
import { bindCameraInput } from './input';
import { createMap, createRenderer } from './renderer';
import { maps, randomMapId } from '../shared/game/maps/maps';
import type { MapId } from '../shared/game/maps/maps';
import { PhysicsWorld } from './physics-world';
import { bindWeaponInput } from './weapon-input';
import type { OrientationManager } from './platform/orientation-manager';
import { OrientationRoot } from './platform/orientation-root';
import type { BattleClient } from './network/battle-client';
import type { RemoteBattle } from './network/remote-battle';
import './style.css';
import './game-hud.css';

const automaticCameraMotion = false;
const stillCameraOffset = { x: 0, y: 0 };

export async function startMission(orientation: OrientationManager, difficulty: BotDifficulty,
  returnToMenu: () => void, restartMission: () => void, fighter = starterFighter, inventory?: Promise<readonly BattleInventoryItem[]>,
  claimMissionReward?: ClaimMissionReward, profile?: MissionPlayerProfile, playerMaxHp = duelConfig.maxHp, signal?: AbortSignal) {
  const mission: MissionParameters = {
    difficulty,
    player: { maxHp: playerMaxHp, appearance: fighter },
    bot: {
      maxHp: rollBotMaxHp(playerMaxHp, difficulty),
      appearance: { ...starterFighter, skin: 1 + Math.floor(Math.random() * 4) },
    },
  };
  await startBattle(orientation, returnToMenu, randomMapId(), mission, restartMission, inventory, claimMissionReward, profile, signal);
}

export function startOnlineBattle(orientation: OrientationManager, network: BattleClient, signal: AbortSignal, returnToMenu: (reopenDuel?: boolean) => void, inventory?: Promise<readonly BattleInventoryItem[]>) {
  return startBattle(orientation, returnToMenu, network.info.mapId, { network, signal }, undefined, inventory);
}

async function startBattle(orientation: OrientationManager, returnToMenu: (reopenDuel?: boolean) => void, mapId: MapId,
  mode: MissionParameters | { network: BattleClient; signal: AbortSignal }, restartMission?: () => void, inventory?: Promise<readonly BattleInventoryItem[]>,
  claimMissionReward?: ClaimMissionReward, profile?: MissionPlayerProfile, missionSignal?: AbortSignal) {
  const online = 'network' in mode ? mode : undefined;
  const mission = 'difficulty' in mode ? mode : undefined;
  const externalSignal = online?.signal ?? missionSignal;
  const controller = new AbortController();
  const { signal } = controller;
  const cancel = () => controller.abort(externalSignal?.reason);
  const disconnect = () => {
    try { online?.network.checkConnection(); } catch (error) { controller.abort(error); }
  };
  const cleanups: ((preserve: boolean) => void)[] = [];
  void inventory?.catch(() => {}); // The caller starts inventory loading before battle preparation.
  function release(preserve = false) {
    controller.abort();
    for (const cleanup of cleanups.splice(0).reverse()) {
      try { cleanup(preserve); } catch (error) { console.error(error); }
    }
  }

  function acquire<T>(value: T, dispose: (value: T) => void) {
    if (signal.aborted) {
      dispose(value);
      signal.throwIfAborted();
    }
    cleanups.push(() => dispose(value));
    return value;
  }

  async function prepareOnlineWeapons(network: BattleClient) {
    const loading = new AbortController();
    const art = acquire(createWeaponArt(AbortSignal.any([signal, loading.signal])), value => value.dispose());
    let version: number | undefined;
    let preparation: Promise<void> | undefined;
    let timeout: number | undefined;
    let observedOffer = false;
    let stopWaitingForPreview: (() => void) | undefined;
    function observeOffer() {
      if (network.disconnected) {
        window.clearTimeout(timeout);
        loading.abort();
        return;
      }
      const offer = network.weaponOffer;
      if (offer?.version === version || signal.aborted) return;
      window.clearTimeout(timeout);
      version = offer?.version;
      preparation = undefined;
      if (!offer) return;

      observedOffer = true;
      stopWaitingForPreview?.();
      const isCurrent = () => !signal.aborted && network.connected && network.weaponOffer?.version === offer.version;
      timeout = window.setTimeout(() => {
        if (isCurrent()) network.failWeaponAssets(Error('Истекло время загрузки моделей оружия.'));
      }, 30_000);
      const job = art.prepare(availableWeaponConfigs(offer.loadouts, offer.teleportStock));
      preparation = job;
      void job.then(() => {
        if (!isCurrent()) return;
        window.clearTimeout(timeout);
        network.prepareWeaponVersion(offer.version);
      }, error => {
        if (!isCurrent()) return;
        window.clearTimeout(timeout);
        network.failWeaponAssets(error);
      });
    }
    const unsubscribe = network.onChange(observeOffer);
    cleanups.push(() => {
      unsubscribe();
      window.clearTimeout(timeout);
    });
    observeOffer();
    const preview = network.info.weaponPreview;
    // The second arrival and players rejoining a live match get both loadouts in info.
    if (network.info.weaponOffer) await preparation;
    else if (preview && !observedOffer) {
      const superseded = new Promise<void>(resolve => { stopWaitingForPreview = resolve; });
      try {
        // Stop waiting when the final offer arrives and let shared requests finish.
        await Promise.race([
          art.prepare(availableWeaponConfigs(preview.loadouts, preview.teleportStock)),
          superseded,
        ]);
      } catch (error) {
        if (!observedOffer) throw error;
      } finally {
        stopWaitingForPreview = undefined;
      }
    }
    signal.throwIfAborted();
    return art;
  }

  async function prepare() {
    signal.throwIfAborted();
    if (!Object.hasOwn(maps, mapId)) throw Error(`Неизвестная карта матча: ${mapId}`);
    const mapConfig = maps[mapId];
    const art = acquire(new BattleCharacterArt(signal), value => value.dispose());
    const mapJob = createMap(mapId, signal)
      .then(value => acquire(value, result => result.dispose()));
    const rendererJob = createRenderer(true, mapConfig)
      .then(value => acquire(value, result => result.destroy({ removeView: true })));
    const sourceJob = DestructibleTerrain.loadSource(mapId, signal);
    const clipperJob = DestructibleTerrain.loadClipper(signal);
    const arsenalJob = mission ? Promise.resolve(inventory).then(items => {
      signal.throwIfAborted();
      return prepareMissionArsenal(items ?? [], mission.difficulty);
    }) : undefined;
    const weaponsJob = online?.network.selectiveWeaponAssets
      ? prepareOnlineWeapons(online.network)
      : (arsenalJob ? arsenalJob.then(arsenal => loadWeaponArt(signal, arsenal.configs)) : loadWeaponArt(signal))
        .then(value => acquire(value, result => result.dispose()));
    const rapierJob = mission ? loadRapier() : undefined;
    const remoteJob = online ? import('./network/remote-battle') : undefined;
    const initialAppearances = mission ? [mission.player.appearance, mission.bot.appearance]
      : online!.network.info.players.map(player => player.appearance ?? starterFighter);
    const loadCharacters = (appearances: typeof initialAppearances) =>
      Promise.all(appearances.map(fighter => art.load(fighter)));
    const characterJob = loadCharacters(initialAppearances);
    const sceneJob = prepareScene();
    const [renderer, scene] = await Promise.all([rendererJob, sceneJob]);
    return { renderer, ...scene };

    async function prepareScene() {
      const [map, source, clipper, weapons, characters, api, remoteModule, arsenal] = await Promise.all([
        mapJob, sourceJob, clipperJob, weaponsJob, characterJob, rapierJob, remoteJob, arsenalJob,
      ]);
      signal.throwIfAborted();
      const { world, backgroundLayer, terrainLayer, mapWidth, mapHeight } = map;
      const orientationRoot = new OrientationRoot();
      cleanups.push(() => {
        backgroundLayer.removeFromParent();
        world.removeFromParent();
        orientationRoot.destroy({ children: true });
      });
      orientationRoot.mount(backgroundLayer, world);
      const terrain = acquire(DestructibleTerrain.create(world, terrainLayer, mapWidth, mapHeight, clipper, source),
        value => value.dispose());
      const effects = acquire(new EffectsManager(world), value => value.dispose());
      const audio = acquire(new AudioManager(), value => value.dispose());
      const emit: EmitCue = (cue) => {
        try { effects.receive(cue); } catch (error: unknown) { console.error(error); }
        try { audio.receive(cue); } catch (error: unknown) { console.error(error); }
      };

      let physics: PhysicsWorld | undefined;
      let remote: RemoteBattle | undefined;
      if (online && remoteModule) {
        await rendererJob;
        signal.throwIfAborted();
        let appearances = initialAppearances;
        let currentArt = characters;
        async function refreshAppearances(network: BattleClient) {
          const updated = network.info.players.map(player => player.appearance ?? starterFighter);
          if (updated.length === appearances.length && updated.every((fighter, index) => {
            const previous = appearances[index];
            return previous.fighterKey === fighter.fighterKey && previous.skin === fighter.skin;
          })) return;
          appearances = updated;
          currentArt = await loadCharacters(updated);
        }
        await refreshAppearances(online.network);
        signal.throwIfAborted();
        await online.network.ready(terrain, signal);
        signal.throwIfAborted();
        await refreshAppearances(online.network);
        signal.throwIfAborted();
        remote = new remoteModule.RemoteBattle(online.network, world, emit, art, weapons, currentArt, appearances, inventory);
        const activeRemote = remote;
        cleanups.push(preserve => activeRemote.dispose(preserve));
      } else if (mission && api) {
        physics = acquire(new PhysicsWorld(api, world, terrain, mapConfig, weapons, emit, characters[0]!, characters[1]!),
          value => value.dispose());
      }
      map.bringWaterToFront();
      return { map, orientationRoot, effects, audio, emit, physics, remote, arsenal };
    }
  }

  let aborted!: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    aborted = () => reject(signal.reason);
    signal.addEventListener('abort', aborted, { once: true });
  });
  externalSignal?.addEventListener('abort', cancel);
  const stopCheckingConnection = online?.network.onChange(disconnect);
  try {
    if (externalSignal?.aborted) cancel();
    disconnect();
    const prepared = await Promise.race([prepare(), interrupted]);
    signal.throwIfAborted();
    mountBattle(prepared);
  } catch (error) {
    release();
    throw error;
  } finally {
    signal.removeEventListener('abort', aborted);
    externalSignal?.removeEventListener('abort', cancel);
    stopCheckingConnection?.();
  }

  function mountBattle(prepared: Awaited<ReturnType<typeof prepare>>) {
    const { map, renderer, orientationRoot, effects, audio, emit, physics, remote, arsenal } = prepared;
    const { world, resizeBackground, mapWidth, mapHeight } = map;
    const viewport = document.querySelector<HTMLElement>('#viewport')!;
    const menuButton = document.querySelector<HTMLButtonElement>('#battle-menu')!;
    const recoverButton = document.querySelector<HTMLButtonElement>('#battle-recover')!;
    const restartBattle = document.querySelector<HTMLButtonElement>('#battle-restart')!;
    let followCamera: boolean = automaticCameraMotion;
    const presentationInput = new AbortController();
    const teardown: (() => void)[] = [];
    let disposed = false;
    function dispose(preserve = false) {
      if (disposed) return;
      disposed = true;
      presentationInput.abort();
      for (const cleanup of teardown.reverse()) {
        try { cleanup(); } catch (error) { console.error(error); }
      }
      release(preserve);
    }
    try {
      const camera = new Camera(world, mapWidth, mapHeight);
      const unlockAudio = (event: Event) => { if (event.isTrusted) audio.unlock(); };
      const unlockOptions = { capture: true, signal: presentationInput.signal };
      document.addEventListener('pointerup', unlockAudio, unlockOptions);
      document.addEventListener('keydown', unlockAudio, unlockOptions);
      let width = 0;
      let height = 0;
      const canvasSizes = new WeakMap<typeof renderer, string>();

      function resizeCanvas(target: typeof renderer, resolution: number) {
        const { canvasWidth, canvasHeight } = orientation;
        const key = `${canvasWidth}/${canvasHeight}/${resolution}`;
        if (canvasSizes.get(target) === key) return false;
        target.resize(canvasWidth, canvasHeight, resolution);
        canvasSizes.set(target, key);
        return true;
      }
      let battle: BattleSession | undefined;
      function resize() {
        const nextWidth = orientation.width;
        const nextHeight = orientation.height;
        const nextDpr = 2;
        if (!nextWidth || !nextHeight) return;
        const canvasChanged = resizeCanvas(renderer, nextDpr);
        if (nextWidth === width && nextHeight === height && !canvasChanged) return;

        const initial = width === 0;
        const dimensionsChanged = nextWidth !== width || nextHeight !== height;
        width = nextWidth;
        height = nextHeight;

        if (dimensionsChanged) {
          resizeBackground(width, height);
          camera.resize(width, height, initial);
        }
      }

      resize();
      const inputLocked = () => disposed;
      const controlsLocked = () => inputLocked() || (!physics && !remote);
      const session = () => remote ?? battle;
      const movementLocked = () => controlsLocked() || !(session()?.canMove ?? !physics?.weapon.projectiles.count);
      const weaponLocked = () => controlsLocked() || !(session()?.canControl ?? !physics?.weapon.projectiles.count);
      const onlineBattle = remote;
      const shell = viewport.closest<HTMLElement>('#game-shell')!;
      const desktopKeyboard = () => shell.dataset.mobile === 'false';
      shell.querySelector<HTMLDetailsElement>('.hud-keyboard-help')!.open = false;
      const characterInput = bindCharacterInput(
        () => movementLocked() || (!!onlineBattle && document.hidden),
        desktopKeyboard,
        onlineBattle && ((input) => onlineBattle.updateMovement(input)),
      );
      teardown.push(() => characterInput.dispose());
      const weaponInput = bindWeaponInput(weaponLocked, desktopKeyboard, () => !battle?.botTurn);
      teardown.push(() => weaponInput.dispose());
      let cameraInput: ReturnType<typeof bindCameraInput> | undefined;
      function resetGestures() {
        cameraInput?.reset();
        characterInput.clear();
        weaponInput.cancel();
        remote?.cancel();
      }

      teardown.push(() => orientation.setScene(null, () => {}));
      orientation.setScene(orientationRoot, () => {
        if (disposed) return;
        resetGestures();
        resize();
      });

      teardown.push(() => {
        menuButton.onclick = recoverButton.onclick = restartBattle.onclick = null;
        restartBattle.hidden = false;
      });
      restartBattle.onclick = () => {
        if (!battle?.finished || disposed || !restartMission) return;
        dispose();
        restartMission();
      };

      cameraInput = bindCameraInput(renderer.canvas, camera, orientation, inputLocked, () => { followCamera = false; });
      teardown.push(() => cameraInput?.dispose());
      const local = physics;
      if (local) {
        weaponInput.enable({
          get angle() { return local.weapon.aim.angle; },
          get aimLimits() { return local.weapon.selected.held; },
          get canAim() { return local.character.canAim || local.weapon.automaticActive; },
          get instantFire() { return local.weapon.selected.projectile.mode === 'hitscan'; },
          fire: () => local.weapon.fire(local.character),
          startCharge: () => local.command({ type: 'CHARGE' }) && local.weapon.hold(local.character),
          release: () => local.weapon.release(),
          cancel: () => local.weapon.cancelCharge(),
          setAim: (degrees) => {
            if (local.command({ type: 'AIM', angle: degrees * Math.PI / 180 })) local.weapon.aim.setDegrees(degrees);
          },
        });
      }
      if (remote) {
        weaponInput.enable(remote);
        remote.bindInput(characterInput.clear, weaponInput.cancel);
      }
      restartBattle.hidden = !!remote;

      const weaponControls = document.querySelector<HTMLElement>('#weapon-controls')!;
      const fps = document.querySelector<HTMLOutputElement>('#fps')!;
      let fpsStart: number | undefined;
      let fpsFrames = 0;
      let currentFps: number | undefined;
      let battleFpsFrames = 0;
      let battleFpsSeconds = 0;
      let battleFpsLastFrame: number | undefined;
      const unsubscribeFps = online?.network.onChange(() => {
        if (online.network.paused) battleFpsLastFrame = undefined;
      });
      function resetBattleFps() {
        battleFpsFrames = 0;
        battleFpsSeconds = 0;
        battleFpsLastFrame = undefined;
        fps.textContent = `FPS: ${currentFps ?? '—'} | AVG: —`;
      }
      teardown.push(() => {
        unsubscribeFps?.();
        fps.hidden = true;
        weaponControls.classList.remove('facing-left');
      });
      resetBattleFps();
      fps.hidden = false;
      let frameId = 0;
      let lastFrame: number | undefined;
      let wasMovementLocked = true;
      let openingFramed = false;
      function render(now: number, scheduleNext = true) {
        const delta = lastFrame === undefined ? 0 : (now - lastFrame) / 1000;
        lastFrame = now;
        weaponInput.update(Math.min(delta, 0.1));
        physics?.frame(now, characterInput.read);
        online?.network.advancePrediction(now);
        const locked = movementLocked();
        if (locked !== wasMovementLocked) {
          if (locked && !remote) characterInput.clear();
          characterInput.setEnabled(!locked);
          wasMovementLocked = locked;
        }
        const actor = physics?.character.view;
        const target = remote
          ? remote.renderScene(now, Math.min(delta, 0.1), audio)
          : physics?.cameraTarget(battle?.retreating ?? false) ?? actor;
        if (physics) {
          const { weapon } = physics;
          audio.syncCharge(weapon.power, battle?.finished ? 0 : weapon.chargeDuration);
          audio.syncFlights(battle?.finished ? [] : weapon.projectiles.rocketIds());
        }
        const facing = remote?.localFacing ?? (battle ? physics?.fighterAt(0).facing : physics?.character.facing);
        weaponControls.classList.toggle('facing-left', facing === -1);
        const framedNow = !openingFramed && width > 0 && height > 0 && camera.frameFighters(
          remote ? remote.fighterViewAt(0) : physics?.fighterAt(0)?.view,
          remote ? remote.fighterViewAt(1) : physics?.fighterAt(1)?.view,
        );
        if (framedNow) openingFramed = true;
        else if (target?.visible && followCamera) camera.follow(target.position, delta);
        effects.frame(delta);
        const shake = automaticCameraMotion ? effects.offset : stillCameraOffset;
        battle?.render(now, shake);
        remote?.renderHud(now, shake);
        const current = session();
        const battleActive = !!current && !current.finished;
        orientation.bridge.setBattleActive(battleActive);
        if (battleActive && !online?.network.paused && !document.hidden) {
          if (battleFpsLastFrame !== undefined && now > battleFpsLastFrame) {
            battleFpsFrames++;
            battleFpsSeconds += (now - battleFpsLastFrame) / 1000;
          }
          battleFpsLastFrame = now;
        } else {
          battleFpsLastFrame = undefined;
        }
        if (fpsStart === undefined) fpsStart = now;
        else fpsFrames++;
        const elapsed = now - fpsStart;
        if (elapsed >= 500) {
          currentFps = Math.round(fpsFrames * 1000 / elapsed);
          const averageFps = battleFpsSeconds > 0 ? Math.round(battleFpsFrames / battleFpsSeconds) : '—';
          const text = `FPS: ${currentFps} | AVG: ${averageFps}`;
          if (fps.textContent !== text) fps.textContent = text;
          fpsStart = now;
          fpsFrames = 0;
        }
        orientationRoot.shake(shake);
        map.updateWater(delta, -shake.x, width, height - shake.y);
        renderer.render(orientationRoot);
        if (scheduleNext) frameId = requestAnimationFrame(render);
      }
      function syncVisibility() {
        cancelAnimationFrame(frameId);
        physics?.resetClock();
        lastFrame = undefined;
        fpsStart = undefined;
        fpsFrames = 0;
        battleFpsLastFrame = undefined;
        audio.setVisible(!document.hidden);
        if (document.hidden) {
          resetGestures();
          online?.network.suspendPrediction();
        } else if (!disposed) {
          remote?.discardBackgroundAudio();
          online?.network.resumePrediction();
          remote?.resumeLocalPresentation(performance.now());
          frameId = requestAnimationFrame(render);
        }
      }

      const leaveDuel = document.querySelector<HTMLButtonElement>('#leave-duel')!;
      const canLeaveDuel = () => !disposed && !!online?.network.latest &&
        !online.network.hasMatchHealth && !remote?.finished;
      const syncLeaveDuel = () => { leaveDuel.hidden = !canLeaveDuel(); };
      const unsubscribeLeaveDuel = online?.network.onChange(syncLeaveDuel);
      teardown.push(() => {
        leaveDuel.hidden = true;
        unsubscribeLeaveDuel?.();
      });
      syncLeaveDuel();
      if (online) {
        leaveDuel.addEventListener('click', () => {
          if (!canLeaveDuel()) return;
          dispose();
          returnToMenu();
        }, { signal: presentationInput.signal });
      }
      menuButton.onclick = () => {
        if (!(remote ?? battle)?.finished) return;
        dispose();
        returnToMenu();
      };
      recoverButton.disabled = false;
      recoverButton.onclick = online ? async () => {
        recoverButton.disabled = true;
        try {
          await online.network.leaveForRecovery();
        } finally {
          if (!disposed) {
            dispose();
            returnToMenu(true);
          }
        }
      } : null;
      window.addEventListener('pagehide', (event) => {
        battleFpsLastFrame = undefined;
        if (!event.persisted) dispose(true);
      }, { signal: presentationInput.signal });
      window.addEventListener('blur', resetGestures, { signal: presentationInput.signal });
      document.addEventListener('visibilitychange', syncVisibility, { signal: presentationInput.signal });
      teardown.push(() => battle?.dispose());
      teardown.push(() => {
        cancelAnimationFrame(frameId);
        resetGestures();
        orientation.bridge.setBattleActive(false);
        delete document.body.dataset.mode;
      });
      signal.throwIfAborted();
      document.body.dataset.mode = 'battle';
      if (physics && mission && arsenal) {
        characterInput.clear();
        weaponInput.cancel();
        battle = new BattleSession(physics, world, inputLocked, emit, mission, arsenal, weaponInput.cancel, claimMissionReward, profile);
      }
      orientation.bridge.setBattleActive(remote ? !remote.finished : true);
      signal.throwIfAborted();
      viewport.append(renderer.canvas);
      // Draw before returning to the lobby, which then dismisses the loading dialog.
      render(performance.now(), false);
      syncVisibility();
      online?.network.sceneRendered();
    } catch (error) {
      dispose();
      throw error;
    }
  }
}
