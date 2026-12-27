import { createGameApi } from '../../network/game-api';
import { DuelInvites, DuelInviteError, InvalidDuelInviteError, type DuelEntry, type PlayerProgress } from '../../network/duel-invites';
import {
  clearMaxToken, maxSessionScope, restoreMaxInvitation, restoreMaxToken, saveMaxInvitation, saveMaxToken, type MaxInvitation,
} from '../../network/max-session';
import type { BattleClient } from '../../network/battle-client';
import { DuelAlreadyOpenError, duelIdPattern, duelInviteCodePattern, invalidDuelInvite } from '../../network/duel-config';
import { duelConfig as battleConfig } from '../../battle/battle-config';
import type { MissionPlayerProfile } from '../../battle-session';
import type { BotDifficulty } from '../../battle/bot-config';
import type { DuelReward } from '../../network/duel-config';
import { missionRewards } from '../../battle/mission-rewards';
import { OrientationManager } from '../../platform/orientation-manager';
import type { UserProfile } from '../../platform/user-profile';
import '../../style.css';
import './lobby.css';
import {
  diagnosticErrorKind, mountSessionDiagnostics, recordGameApiResult, recordInitScope, recordMaxBridge,
  recordSessionError, recordSessionToken, recordStartupFailure,
} from './session-diagnostics';
import './game-modes.css';
import { createLobbyDialogs } from '../dialogs/lobby-dialogs';
import { fighterImage } from '../../fighter-assets';
import { starterFighter, type FighterSelection, type RequestFighters } from '../../network/fighters-api';
import { mountPlayers } from '../players/players';
import { mountArsenal } from '../arsenal/arsenal';
import { readArsenal, type RequestArsenal } from '../../network/arsenal-api';

const shell = document.querySelector<HTMLElement>('#game-shell')!;
const viewport = document.querySelector<HTMLElement>('#viewport')!;
const overlay = document.querySelector<HTMLElement>('#ui-overlay')!;
const menu = document.querySelector<HTMLElement>('#main-menu')!;
const startup = document.querySelector<HTMLElement>('#startup')!;
const startupError = document.querySelector<HTMLElement>('#startup-error')!;
const startupReload = document.querySelector<HTMLButtonElement>('#startup-reload')!;
const startupTitle = document.querySelector<HTMLElement>('#startup-error-title')!;
const startupDescription = document.querySelector<HTMLElement>('#startup-error-description')!;
const defaultStartupTitle = startupTitle.textContent;
const defaultStartupDescription = startupDescription.textContent;
type StartupError = 'connection' | 'authorization' | 'banned';
let startupReady = false;
let startupFailure: StartupError | undefined;

const sessionPageEvent = mountSessionDiagnostics(overlay, () => ({ lobby: !menu.hidden, ready: startupReady }));
startupReload.addEventListener('click', () => {
  sessionPageEvent('startup reload');
  window.location.reload();
});

function finishStartup() {
  startupReady = true;
  startup.hidden = true;
  if (document.body.dataset.mode === 'battle') return;
  shell.classList.add('menu-open');
  menu.hidden = false;
  menu.inert = false;
}

function showStartupError(kind: StartupError = 'connection') {
  startupReady = false;
  menu.hidden = true;
  menu.inert = true;
  startupTitle.textContent = kind === 'authorization' ? 'Не удалось войти в игру'
    : kind === 'banned' ? 'Аккаунт заблокирован' : defaultStartupTitle;
  startupDescription.textContent = kind === 'authorization' ? 'Закройте игру и откройте её заново через MAX.'
    : kind === 'banned' ? 'Доступ к игре ограничен.' : defaultStartupDescription;
  startupDescription.hidden = !startupDescription.textContent;
  startupReload.hidden = kind !== 'connection';
  startupError.hidden = false;
  startup.hidden = true;
}

const home = menu.querySelector<HTMLElement>('#lobby-home')!;
const play = home.querySelector<HTMLButtonElement>('.play')!;
const modes = menu.querySelector<HTMLDialogElement>('#game-modes')!;
const dialogs = createLobbyDialogs(modes);
const close = modes.querySelector<HTMLButtonElement>('.game-modes-close')!;
const tabs = [...modes.querySelectorAll<HTMLButtonElement>('[role="tab"]')];

const coinBalances = menu.querySelectorAll<HTMLOutputElement>('#coin-balance, #fighters-coin-balance');

function showCoinBalance(coins?: number) {
  const value = coins?.toLocaleString('ru-RU');
  for (const balance of coinBalances) balance.value = value ?? balance.defaultValue;
}

const fightersTrigger = home.querySelector<HTMLButtonElement>('.fighters-link')!;
const fightersScreen = document.getElementById(fightersTrigger.getAttribute('aria-controls')!)!;
const fightersBack = fightersScreen.querySelector<HTMLButtonElement>('.players-back')!;
const arsenalTrigger = home.querySelector<HTMLButtonElement>('.arsenal-link')!;
const arsenalScreen = menu.querySelector<HTMLElement>('#arsenal-catalog')!;
const arsenalBack = arsenalScreen.querySelector<HTMLButtonElement>('.players-back')!;

const lobbyFighterImage = home.querySelector<HTMLImageElement>('[data-lobby-fighter]')!;
let lobbyFighter = starterFighter;

function showFighter(fighter: FighterSelection) {
  lobbyFighter = fighter;
  lobbyFighterImage.src = fighterImage(fighter, 'lobby');
}

interface PlayerRequests {
  arsenal: RequestArsenal;
  fighters: RequestFighters;
  claimMissionReward: (difficulty: BotDifficulty) => Promise<DuelReward | undefined>;
}

let missionPlayerProfile: MissionPlayerProfile | undefined;
let playerSession: Promise<PlayerRequests | undefined> | undefined;

function catalogScreen<Request>(
  trigger: HTMLButtonElement, screen: HTMLElement, back: HTMLButtonElement, title: string,
  mount: () => { prepare(): void; showGuest(): void; showError(): void;
    load(request: Request, signal: AbortSignal): Promise<void> },
  requestFor: (session: PlayerRequests) => Request,
) {
  let view: ReturnType<typeof mount> | undefined;
  let load: AbortController | undefined;

  function cancelLoad() {
    if (load) {
      load.abort();
      load = undefined;
      screen.inert = false;
      dialogs.hide(false);
    }
  }

  function closeScreen() {
    cancelLoad();
    screen.hidden = true;
    home.hidden = false;
    if (startupReady) trigger.focus({ preventScroll: true });
  }

  async function open() {
    if (!startupReady) return;
    const current = view ??= mount();
    cancelLoad();
    current.prepare();
    home.hidden = true;
    screen.hidden = false;
    if (!playerSession) {
      current.showGuest();
      back.focus({ preventScroll: true });
      return;
    }
    const attempt = load = new AbortController();
    screen.inert = true;
    dialogs.loading(title, closeScreen);
    try {
      const session = await playerSession;
      attempt.signal.throwIfAborted();
      if (session) await current.load(requestFor(session), attempt.signal);
      else current.showGuest();
    } catch {
      if (load === attempt) current.showError();
    } finally {
      if (load === attempt) {
        load = undefined;
        screen.inert = false;
        dialogs.hide(false);
        back.focus({ preventScroll: true });
      }
    }
  }

  trigger.addEventListener('click', () => void open());
  back.addEventListener('click', closeScreen);
  return {
    open,
    close: closeScreen,
    reset() {
      cancelLoad();
      if (view) {
        view.prepare();
        view.showGuest();
      }
    },
  };
}

const arsenalCatalog = catalogScreen(arsenalTrigger, arsenalScreen, arsenalBack, 'Загрузка арсенала…',
  () => mountArsenal(arsenalScreen, showCoinBalance), (session) => session.arsenal);
const fightersCatalog = catalogScreen(fightersTrigger, fightersScreen, fightersBack, 'Загрузка бойцов…',
  () => mountPlayers(fightersScreen, (fighter, coins) => {
    showFighter(fighter);
    showCoinBalance(coins);
  }), (session) => session.fighters);

function selectTab(tab: HTMLButtonElement) {
  for (const candidate of tabs) {
    const active = candidate === tab;
    candidate.setAttribute('aria-selected', String(active));
    candidate.tabIndex = active ? 0 : -1;
    document.getElementById(candidate.getAttribute('aria-controls')!)!.inert = !active;
  }
  if (tab !== tabs[0]) inviteScreenRevision++;
}

function openModes() {
  selectTab(tabs[0]);
  if (modes.open) return;
  registeringInvites.clear();
  inviteFriend.disabled = false;
  home.inert = true;
  modes.show();
}

function closeModes(restoreFocus = true) {
  if (!modes.open) return;
  inviteScreenRevision++;
  modes.close();
  home.inert = false;
  if (restoreFocus) play.focus({ preventScroll: true });
}

function showLobby() {
  if (!startupReady || startupFailure) return;
  shell.classList.add('menu-open');
  menu.hidden = false;
  menu.inert = false;
  play.focus({ preventScroll: true });
  queueMicrotask(handleDuelLaunch);
}

function hideLobby() {
  dialogs.hide(false);
  closeModes(false);
  shell.classList.remove('menu-open');
  menu.hidden = true;
}

play.addEventListener('click', openModes);
for (const tab of tabs) {
  tab.addEventListener('click', () => selectTab(tab));
  tab.addEventListener('keydown', (event) => {
    const destinations: Record<string, HTMLButtonElement> = {
      ArrowLeft: tabs[1 - tabs.indexOf(tab)],
      ArrowRight: tabs[1 - tabs.indexOf(tab)],
      Home: tabs[0],
      End: tabs[1],
    };
    const destination = destinations[event.key];
    if (!destination) return;
    event.preventDefault();
    selectTab(destination);
    destination.focus();
  });
}

let pending: AbortController | undefined;
function dismissModes() {
  if (close.disabled) return;
  pending?.abort();
  closeModes();
}

close.addEventListener('click', dismissModes);
modes.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  dismissModes();
});

const profileName = menu.querySelector<HTMLElement>('#menu-profile-name')!;
const profileInitials = menu.querySelector<HTMLElement>('#menu-profile-initials')!;
let avatar: HTMLImageElement | undefined;

function showProfile(profile: UserProfile) {
  const name = profile.firstName || profile.username ||
    (profile.source === 'guest' ? 'Гость' : 'Пользователь MAX');
  profileName.textContent = name;
  profileInitials.textContent = (Array.from(name)[0] ?? '').toUpperCase();

  avatar?.remove();
  avatar = undefined;
  profileInitials.hidden = false;
  if (!profile.photoUrl) return;
  const photo = document.createElement('img');
  photo.alt = '';
  photo.draggable = false;
  photo.hidden = true;
  photo.referrerPolicy = 'no-referrer';
  photo.addEventListener('load', () => {
    if (avatar !== photo) return;
    photo.hidden = false;
    profileInitials.hidden = true;
  }, { once: true });
  photo.addEventListener('error', () => {
    photo.remove();
    if (avatar === photo) profileInitials.hidden = false;
  }, { once: true });
  profileInitials.after(photo);
  avatar = photo;
  photo.src = profile.photoUrl;
}

let duelInvites: DuelInvites | undefined;
let requestedInitData: string | undefined;
const menuPlayerHealth = menu.querySelector<HTMLElement>('#menu-player-health')!;
const menuPlayerHealthLabel = menu.querySelector<HTMLElement>('#menu-player-health-label')!;
let playerMaxHp = battleConfig.maxHp;
let profileSessionRevision = 0;
let profileRequests: AbortController | undefined;
let missionLoad: AbortController | undefined;
let progressRevision = 0;
let progressUpdate: Promise<unknown> | undefined;
let progressStale = false;

function showMaxHp(maxHp = battleConfig.maxHp) {
  playerMaxHp = maxHp;
  menuPlayerHealth.textContent = `${maxHp} HP`;
  menuPlayerHealthLabel.setAttribute('aria-label', `${maxHp} единиц здоровья`);
}

async function refreshProgress(invites: DuelInvites, revision: number) {
  if (invites !== duelInvites || revision !== progressRevision) return;
  const player = await invites.progress();
  if (invites !== duelInvites || revision !== progressRevision) return;
  if (!player || !Number.isFinite(player.xp) || !Number.isFinite(player.coins) ||
      !Number.isFinite(player.maxHp) || (player.rank !== null && !Number.isFinite(player.rank))) {
    throw Error('Не удалось обновить профиль.');
  }
  showProgress(player);
  progressStale = false;
}

function trackProgress<T>(invites: DuelInvites, update: (revision: number) => Promise<T>) {
  if (invites !== duelInvites) return update(progressRevision);
  const revision = ++progressRevision;
  progressStale = true;
  // A refresh queued after a reward must read only after the reward has settled.
  const job = Promise.resolve(progressUpdate).then(() => update(revision));
  progressUpdate = job.catch(() => {});
  return job;
}

const profileRank = menu.querySelector<HTMLElement>('.profile .rank')!;
const profileExperience = menu.querySelector<HTMLElement>('.profile .experience')!;
const experienceLabel = profileExperience.querySelector('span')!;

function resetProfile() {
  profileSessionRevision++;
  profileRequests?.abort();
  profileRequests = undefined;
  missionLoad?.abort();
  requestedInitData = undefined;
  missionPlayerProfile = undefined;
  duelInvites = undefined;
  playerSession = undefined;
  progressUpdate = undefined;
  progressStale = false;
  inviteScreenRevision++;
  pending?.abort();
  pending = undefined;
  launchInvitation = undefined;
  observedStart = [];
  invitationScope = undefined;
  resuming = undefined;
  deferredDuel = undefined;
  attemptedStart = undefined;
  alreadyOpenDialog = false;
  dialogs.hide(false);
  closeModes(false);

  showProfile({ source: 'guest' });
  profileRank.hidden = true;
  profileRank.textContent = '';
  profileRank.removeAttribute('aria-label');
  profileExperience.removeAttribute('aria-valuenow');
  profileExperience.removeAttribute('aria-valuemax');
  profileExperience.removeAttribute('aria-valuetext');
  profileExperience.style.setProperty('--experience-ratio', '0');
  experienceLabel.textContent = '—';
  showCoinBalance();
  showFighter(starterFighter);
  showMaxHp();
  arsenalCatalog.reset();
  fightersCatalog.reset();
}

function presentStartupFailure() {
  if (!startupFailure || document.body.dataset.mode === 'battle' || !startupError.hidden) return;
  resetProfile();
  arsenalCatalog.close();
  fightersCatalog.close();
  recordStartupFailure(startupFailure);
  showStartupError(startupFailure);
}

function blockLobby(kind: StartupError) {
  if (startupFailure) return;
  startupFailure = kind;
  startupReady = false;
  profileRequests?.abort();
  presentStartupFailure();
}

async function returnToLobby(invites: DuelInvites | undefined, synchronize = false) {
  if (startupFailure) {
    presentStartupFailure();
    return false;
  }
  if (!startupReady || invites !== duelInvites) return false;
  if (invites && (synchronize || progressStale)) {
    startupReady = false;
    hideLobby();
    menu.inert = true;
    startup.hidden = false;
    try {
      // Wait for any queued reward and its profile refresh before deciding whether another read is needed.
      await progressUpdate;
      if (invites !== duelInvites || startupFailure) return false;
      if (synchronize || progressStale) {
        await trackProgress(invites, revision => refreshProgress(invites, revision));
      }
      if (invites !== duelInvites || startupFailure) return false;
      if (progressStale) throw Error('Не удалось обновить профиль.');
    } catch (error) {
      if (invites === duelInvites && !startupFailure) {
        recordSessionError('returnToLobby', diagnosticErrorKind(error));
        blockLobby('connection');
      }
      return false;
    }
    startup.hidden = true;
    startupReady = true;
  }
  showLobby();
  return true;
}

const orientation = new OrientationManager(
  shell, viewport, overlay, null, () => {}, (bridge) => {
    const initData = bridge.status === 'connected' ? bridge.initData || undefined : undefined;
    recordMaxBridge(bridge.status, initData);
    if (bridge.status === 'loading' || startupFailure) return;
    if (initData && requestedInitData === initData) return;
    recordSessionToken('none');
    resetProfile();
    startupReady = false;
    menu.hidden = true;
    menu.inert = true;
    startupError.hidden = true;
    startup.hidden = false;
    if (bridge.status === 'browser' || (import.meta.env.DEV && bridge.status === 'unavailable')) {
      finishStartup();
      return;
    }
    if (bridge.status === 'unavailable') {
      recordSessionError('MAX Bridge', 'unavailable');
      showStartupError();
      return;
    }
    if (!initData) {
      recordSessionError('MAX Bridge', 'missing initData');
      clearMaxToken();
      showStartupError('authorization');
      return;
    }

    requestedInitData = initData;
    const apiUrl = import.meta.env.VITE_API_URL?.trim();
    const controller = profileRequests = new AbortController();
    const session = playerSession = loadPlayer(initData, apiUrl, profileSessionRevision, controller.signal);
    void session.then((requests) => {
      if (playerSession !== session || !requests) return;
      finishStartup();
      void continueDuelLaunch();
      if (!arsenalScreen.hidden) void arsenalCatalog.open();
      if (!fightersScreen.hidden) void fightersCatalog.open();
    });
  },
);
orientation.bridge.ready();

function showProgress(player: PlayerProgress) {
  showMaxHp(player.maxHp);
  const rank = profileRank;
  rank.hidden = typeof player.rank !== 'number';
  if (typeof player.rank === 'number') {
    rank.textContent = String(player.rank);
    rank.setAttribute('aria-label', `Ранг ${player.rank}`);
  }
  const experience = profileExperience;
  const { xp, rankMinXp, nextRankXp } = player;
  const label = experienceLabel;
  if (typeof nextRankXp === 'number') {
    experience.setAttribute('aria-valuemax', String(nextRankXp));
    experience.setAttribute('aria-valuenow', String(xp));
    experience.removeAttribute('aria-valuetext');
    experience.style.setProperty('--experience-ratio', String(xp / nextRankXp));
    label.textContent = `${xp}/${nextRankXp}`;
  } else {
    const maxRank = typeof rankMinXp === 'number' && nextRankXp === null;
    experience.setAttribute('aria-valuemax', '100');
    if (maxRank) experience.setAttribute('aria-valuenow', '100');
    else experience.removeAttribute('aria-valuenow');
    experience.setAttribute('aria-valuetext', maxRank ? `${xp} XP, максимальный ранг` : `${xp} XP`);
    experience.style.setProperty('--experience-ratio', maxRank ? '1' : '0');
    label.textContent = `${xp} XP`;
  }
  showCoinBalance(player.coins);
}

async function openCreatorDuel(entry: DuelEntry, start?: string) {
  if (pending || alreadyOpenDialog || !duelInvites || menu.hidden) return;
  if (resuming) {
    deferredDuel ??= { entry, start };
    return;
  }
  const attempt = pending = new AbortController();
  const sessionRevision = profileSessionRevision;
  const signal = AbortSignal.any([attempt.signal, AbortSignal.timeout(60000)]);
  inviteScreenRevision++;
  dialogs.loading('Загрузка дуэли…', () => attempt.abort());
  let network: BattleClient | undefined;
  const invitesForAttempt = duelInvites;
  let confirmed = false;
  const setState = (state: MaxInvitation) => {
    if (sessionRevision === profileSessionRevision) updateInvitation(state);
  };
  const opening = start !== undefined && launchInvitation?.state === 'pending';
  if (opening) setState({ start, state: 'opening' });
  try {
    const invites = invitesForAttempt;
    const opened = await invites.open(entry, signal, start ? battleId => {
      confirmed = true;
      setState({ start, state: 'handled', battleId });
    } : undefined);
    if ('network' in opened) network = opened.network;
    signal.throwIfAborted();
    if ('kind' in opened) {
      invites.rememberBattle();
      dialogs.duelInterrupted(() => {
        closeModes(false);
        showLobby();
      });
      return;
    }
    if ('outcome' in opened) {
      invites.rememberBattle();
      void trackProgress(invites, revision => refreshProgress(invites, revision)).catch(console.error);
      dialogs.error(opened.outcome, 'Результат дуэли');
      return;
    }
    if ('current' in opened) {
      if (opening) setState({ start, state: 'pending' });
      dialogs.busyDuel(() => void openCreatorDuel({ id: opened.current }));
      return;
    }
    const battle = opened.network;
    invites.rememberBattle(opened.battleId);
    const { startOnlineBattle } = await import('../../main');
    const inventory = loadBattleInventory(signal);
    await startOnlineBattle(orientation, battle, signal, reopenDuel => {
      const completed = Boolean(battle.latest?.result);
      if (completed) {
        if (start) setState({ start, state: 'handled' });
        invites.rememberBattle();
      }
      void returnToLobby(invites, completed).then(ready => {
        if (!ready || invites !== duelInvites) return;
        if (reopenDuel) {
          void openCreatorDuel({ id: opened.battleId });
          return;
        }
        const current = battle.currentBattle;
        if (current) dialogs.busyDuel(() => void openCreatorDuel({ id: current }));
      });
    }, inventory);
    hideLobby();
  } catch (error) {
    network?.dispose();
    if (sessionRevision !== profileSessionRevision) return;
    if (start) {
      if (error instanceof InvalidDuelInviteError) setState({ start, state: 'invalid' });
      else if (!confirmed && opening) setState({ start, state: 'pending' });
    }
    if (attempt.signal.aborted) dialogs.hide();
    else if (error instanceof DuelAlreadyOpenError && !start) {
      alreadyOpenDialog = true;
      closeModes(false);
      showLobby();
      dialogs.duelAlreadyOpen(error.message, () => {
        alreadyOpenDialog = false;
        showLobby();
      });
    } else {
      const message = duelErrorText(error, 'Не удалось открыть дуэль. Откройте игру ещё раз.');
      if (start && !(error instanceof InvalidDuelInviteError)) {
        dialogs.retryDuel(message, () => {
          if (launchInvitation?.start === start && invitesForAttempt === duelInvites) openLaunchInvitation();
        });
      } else dialogs.error(message);
    }
  } finally {
    if (pending === attempt) {
      pending = undefined;
      if (start !== launchInvitation?.start) queueMicrotask(handleDuelLaunch);
    }
  }
}

const inviteFriend = modes.querySelector<HTMLButtonElement>('#duel-invite')!;
const registeringInvites = new Set<string>();
let inviteScreenRevision = 0;
let observedStart: (string | null | undefined)[] = [];
let launchInvitation: MaxInvitation | undefined;
let invitationScope: string | undefined;
let resuming: DuelInvites | undefined;
let deferredDuel: { entry: DuelEntry; start?: string } | undefined;
let attemptedStart: string | undefined;
let alreadyOpenDialog = false;

function duelErrorText(error: unknown, fallback: string) {
  if (error instanceof DuelInviteError) return error.message;
  if (error instanceof Error && error.message === invalidDuelInvite) return error.message;
  return fallback;
}

function duelLaunchParams() {
  return [
    new URLSearchParams(orientation.bridge.initData).get('start_param'),
    orientation.bridge.startParam,
    new URLSearchParams(location.search).get('WebAppStartParam'),
  ];
}

function updateInvitation(invitation: MaxInvitation) {
  const latest = invitation.start === launchInvitation?.start;
  if (latest) launchInvitation = invitation;
  if (invitationScope) saveMaxInvitation(invitationScope, invitation, latest);
}

function readDuelLaunch() {
  const values = duelLaunchParams();
  const changed = values.find((value, index) => value && value !== observedStart[index]);
  if (changed && changed !== launchInvitation?.start) {
    const saved = invitationScope ? restoreMaxInvitation(invitationScope, changed) : undefined;
    launchInvitation = saved ?? { start: changed, state: 'pending' };
    updateInvitation(launchInvitation);
  }
  observedStart = values;
  return launchInvitation;
}

function openLaunchInvitation() {
  const invitation = launchInvitation;
  if (!invitation || invitation.state === 'invalid' || invitation.state === 'opening' ||
    !duelInvites || menu.hidden || pending || resuming || alreadyOpenDialog || inviteFriend.disabled) return;
  const { start } = invitation;
  if (invitation.state === 'handled') {
    if (invitation.battleId) {
      attemptedStart = start;
      void openCreatorDuel({ id: invitation.battleId }, start);
    }
    return;
  }
  attemptedStart = start;
  const code = start.startsWith('accept_') ? start.slice(7) : start;
  const id = start.startsWith('play_') ? start.slice(5) : undefined;
  if (duelInviteCodePattern.test(code)) void openCreatorDuel({ code }, start);
  else if (id && duelIdPattern.test(id)) void openCreatorDuel({ id }, start);
  else {
    updateInvitation({ start, state: 'invalid' });
    dialogs.error(invalidDuelInvite);
  }
}

function openDeferredDuel() {
  const request = deferredDuel;
  if (!request || resuming || pending || missionLoad || alreadyOpenDialog || !duelInvites || menu.hidden) return;
  deferredDuel = undefined;
  void openCreatorDuel(request.entry, request.start);
}

function handleDuelLaunch() {
  if (!duelInvites) return;
  readDuelLaunch();
  if (deferredDuel) {
    openDeferredDuel();
    return;
  }
  if (launchInvitation?.state === 'pending' && launchInvitation.start !== attemptedStart) openLaunchInvitation();
}

async function continueDuelLaunch() {
  const invites = duelInvites;
  if (!invites || pending || resuming) return;
  handleDuelLaunch();
  if (pending || launchInvitation?.state === 'pending' || attemptedStart) return;

  resuming = invites;
  let id: string | null = null;
  let resumeError: string | undefined;
  try {
    id = await invites.resume();
  } catch (error) {
    resumeError = duelErrorText(error, 'Не удалось открыть дуэль.');
  } finally {
    if (resuming === invites) resuming = undefined;
  }
  if (invites !== duelInvites) return;
  const invitation = readDuelLaunch();
  if (deferredDuel) {
    openDeferredDuel();
    return;
  }
  if (invitation?.state === 'pending') {
    handleDuelLaunch();
  } else if (invitation?.state === 'handled' && invitation.battleId) {
    // The usual resume lookup only sees started duels. A confirmed seat may still be waiting.
    openLaunchInvitation();
  } else if (id) {
    await openCreatorDuel({ id });
  } else if (resumeError && !invitation) {
    dialogs.error(resumeError);
  }
}

for (const event of ['pageshow', 'focus', 'popstate', 'hashchange']) {
  window.addEventListener(event, handleDuelLaunch);
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) handleDuelLaunch();
});

inviteFriend.addEventListener('click', async () => {
  if (inviteFriend.disabled || pending || !modes.open || tabs[0].getAttribute('aria-selected') !== 'true') return;
  const invites = duelInvites;
  if (!invites) {
    dialogs.error('Для приглашения друга войдите в игру через MAX.');
    return;
  }
  if (!orientation.bridge.canShareDuelInvite) {
    dialogs.error('Отправка приглашений недоступна в этой версии MAX.');
    return;
  }

  const revision = inviteScreenRevision;
  const isCurrent = () => revision === inviteScreenRevision && invites === duelInvites && modes.open && !menu.hidden;
  let sharedCode: string | undefined;
  try {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const code = 'duel_' + Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    // MAX checks the gesture. Call shareMaxContent before awaiting anything.
    const share = orientation.bridge.shareDuelInvite(code);
    if (!share) throw Error();
    const { status } = await share;
    if (status !== 'shared' || invites !== duelInvites) return;
    sharedCode = code;
    if (isCurrent()) {
      registeringInvites.add(code);
      inviteFriend.disabled = true;
    }
    const battleId = await invites.registerShared(code);
    if (isCurrent()) dialogs.inviteSent(() => void openCreatorDuel({ id: battleId }), () => closeModes());
  } catch (error) {
    if (isCurrent()) {
      if (sharedCode) {
        const detail = duelErrorText(error, 'Сервер не подтвердил регистрацию.');
        dialogs.error(`Не удалось зарегистрировать отправленное приглашение. ${detail}`);
      } else {
        dialogs.error('Не удалось открыть окно приглашения MAX. Попробуйте ещё раз.');
      }
    }
  } finally {
    if (sharedCode && registeringInvites.delete(sharedCode)) {
      inviteFriend.disabled = registeringInvites.size > 0;
    }
    if (isCurrent()) handleDuelLaunch();
  }
});

async function loadPlayer(initData: string, apiUrl: string | undefined, sessionRevision: number,
  sessionSignal: AbortSignal): Promise<PlayerRequests | undefined> {
  async function rejected(response: Response) {
    const blocked = response.status === 403 &&
      (await response.json().catch(() => null))?.error === 'banned';
    sessionSignal.throwIfAborted();
    if (response.status === 401 || blocked) clearMaxToken();
    blockLobby(blocked ? 'banned' : response.status === 401 ? 'authorization' : 'connection');
  }

  try {
    if (!apiUrl) throw Error();
    const api = createGameApi(apiUrl, sessionSignal, (method, path, status) => {
      recordGameApiResult(method, path, status);
      if (typeof status !== 'number' || status >= 500) blockLobby('connection');
    }, authorizationLost);
    const endpoint = new URL('/api/auth/max', apiUrl);
    const scope = await maxSessionScope(initData, endpoint.origin);
    sessionSignal.throwIfAborted();
    recordInitScope(scope);
    invitationScope = scope;
    launchInvitation = scope ? restoreMaxInvitation(scope) : undefined;
    readDuelLaunch();

    const headers = new Headers();
    if (endpoint.hostname.endsWith('.ngrok-free.dev') || endpoint.hostname.endsWith('.ngrok-free.app')) {
      headers.set('ngrok-skip-browser-warning', 'true');
    }
    const getPlayer = (token: string) => {
      headers.set('Authorization', `Bearer ${token}`);
      return api('/api/player', { headers, credentials: 'omit', cache: 'no-store', accountCheck: 'startup' });
    };

    const restored = restoreMaxToken(scope);
    if (restored) recordSessionToken('sessionStorage', restored);
    let response = restored ? await getPlayer(restored) : undefined;
    sessionSignal.throwIfAborted();
    if (!response || response.status === 401) {
      if (response) clearMaxToken();
      headers.delete('Authorization');
      headers.set('Content-Type', 'text/plain');
      const login = await api('/api/auth/max', { method: 'POST', headers, body: initData, credentials: 'omit',
        accountCheck: 'startup' });
      sessionSignal.throwIfAborted();
      if (!login.ok) {
        await rejected(login);
        return;
      }
      const session = await login.json() as { accessToken?: unknown };
      sessionSignal.throwIfAborted();
      if (typeof session?.accessToken !== 'string' || !session.accessToken) throw Error();
      recordSessionToken('login', session.accessToken);
      saveMaxToken(scope, session.accessToken);
      headers.delete('Content-Type');
      response = await getPlayer(session.accessToken);
      sessionSignal.throwIfAborted();
    }
    if (!response.ok) {
      await rejected(response);
      return;
    }
    const player = await response.json() as PlayerProgress & MissionPlayerProfile & {
      id: string; fighter?: FighterSelection;
    };
    sessionSignal.throwIfAborted();
    if (typeof player?.id !== 'string' || !player.id || typeof player.nickname !== 'string' ||
      (player.avatarUrl !== null && typeof player.avatarUrl !== 'string') ||
      (player.rank !== null && !Number.isFinite(player.rank)) ||
      !Number.isFinite(player.xp) || !Number.isFinite(player.coins) || !Number.isFinite(player.maxHp)) throw Error();

    function authorizationLost(status: 401 | 403, blocked = false) {
      if (sessionSignal.aborted) return;
      recordSessionError('authorizationLost', blocked ? 'banned' : `HTTP ${status}`);
      clearMaxToken();
      blockLobby(blocked ? 'banned' : status === 401 ? 'authorization' : 'connection');
    }

    const invites = duelInvites = new DuelInvites(apiUrl, headers, player.id, api);
    missionPlayerProfile = { nickname: player.nickname, avatarUrl: player.avatarUrl };
    showProfile({ source: 'max-verified', firstName: player.nickname, photoUrl: player.avatarUrl ?? undefined });
    showProgress(player);
    showFighter(player.fighter ?? starterFighter);
    async function send(path: string, body?: object, signal?: AbortSignal) {
      const requestHeaders = new Headers(headers);
      if (body) requestHeaders.set('Content-Type', 'application/json');
      return api(path, {
        method: body ? 'POST' : 'GET',
        headers: requestHeaders,
        body: body ? JSON.stringify(body) : undefined,
        credentials: 'omit',
        signal,
        accountCheck: 'player',
      });
    }
    return {
      arsenal: (purchase, signal) => send(purchase ? '/api/player/arsenal/purchase' : '/api/player/arsenal', purchase, signal),
      fighters: (action, signal) => send('/api/player/fighters', action, signal),
      claimMissionReward(difficulty) {
        return trackProgress(invites, async revision => {
          if (profileSessionRevision !== sessionRevision) return;
          const response = await send('/api/player/missions/reward', { difficulty });
          if (!response.ok) throw Error('Не удалось подтвердить начисление награды');
          const reward = await response.json() as DuelReward;
          await refreshProgress(invites, revision).catch(console.error);
          return reward;
        });
      },
    };
  } catch (error) {
    if (!sessionSignal.aborted) {
      recordSessionError('loadPlayer', diagnosticErrorKind(error));
      blockLobby('connection');
    }
  }
}

async function loadBattleInventory(signal?: AbortSignal) {
  const session = await playerSession;
  signal?.throwIfAborted();
  if (!session) return [];
  const { player_weapons, weapon_stock } = await readArsenal(session.arsenal, signal);
  return player_weapons.map(item => ({
    ...item, ...weapon_stock?.find(stock => stock.weapon_key === item.weapon_key),
  }));
}

const missions = modes.querySelectorAll<HTMLButtonElement>('[data-difficulty]');

async function playMission(difficulty: BotDifficulty) {
  if (!startupReady || pending || close.disabled) return;
  const sessionRevision = profileSessionRevision;
  const attempt = missionLoad = new AbortController();
  const { signal } = attempt;
  close.disabled = true;
  for (const button of missions) button.disabled = true;
  dialogs.loading('Загрузка миссии…');
  try {
    const [{ startMission }, { ownedWeapons }] = await Promise.all([import('../../main'), import('../../weapon-config')]);
    signal.throwIfAborted();
    const invites = duelInvites;
    const session = await playerSession;
    const inventory = await loadBattleInventory(signal);
    signal.throwIfAborted();
    try {
      ownedWeapons(inventory);
    } catch (error) {
      dialogs.error('Обновите игру для доступа к приобретённому уровню оружия.');
      console.error(error);
      return;
    }
    let retried = false;
    for (;;) {
      signal.throwIfAborted();
      const update = progressUpdate;
      await update;
      signal.throwIfAborted();
      if (update !== progressUpdate) continue;
      const invites = duelInvites;
      if (!progressStale || !invites) break;
      if (retried) throw Error('Не удалось обновить профиль.');
      retried = true;
      void trackProgress(invites, revision => refreshProgress(invites, revision)).catch(console.error);
    }
    await startMission(orientation, difficulty, () => void returnToLobby(invites), () => {
      void returnToLobby(invites).then(ready => {
        if (ready) void playMission(difficulty);
      });
    }, lobbyFighter, Promise.resolve(inventory),
    async () => profileSessionRevision === sessionRevision ? session?.claimMissionReward(difficulty) : undefined,
    missionPlayerProfile, playerMaxHp, signal);
    hideLobby();
  } catch (error) {
    if (signal.aborted) {
      showLobby();
      return;
    }
    dialogs.error('Не удалось запустить бой. Попробуйте ещё раз.');
    console.error(error);
  } finally {
    missionLoad = undefined;
    close.disabled = false;
    for (const button of missions) button.disabled = false;
    openDeferredDuel();
  }
}

for (const button of missions) {
  const difficulty = button.dataset.difficulty as BotDifficulty;
  const { coins, xp } = missionRewards[difficulty];
  button.querySelector('[data-mission-reward="coins"]')!.textContent = `+${coins}`;
  button.querySelector('[data-mission-reward="xp"]')!.textContent = `+${xp} XP`;
  button.addEventListener('click', () => void playMission(difficulty));
}
