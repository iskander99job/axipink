import { DuelInvites, DuelInviteError, type DuelEntry } from '../../network/duel-invites';
import type { BattleClient } from '../../network/battle-client';
import { duelJoinTimeoutMs } from '../../network/protocol';
import { DuelConnectionReplaced, duelIdPattern, duelInviteCodePattern, invalidDuelInvite } from '../../network/duel-config';
import type { BotDifficulty } from '../../battle/bot-config';
import type { MapId } from '../../maps';
import { OrientationManager } from '../../platform/orientation-manager';
import type { UserProfile } from '../../platform/user-profile';
import '../../style.css';
import './lobby.css';
import './game-modes.css';
import { createLobbyDialogs } from '../dialogs/lobby-dialogs';
import { mountPlayers } from '../players/players';
import { mountArsenal, type RequestArsenal } from '../arsenal/arsenal';

const shell = document.querySelector<HTMLElement>('#game-shell')!;
const viewport = document.querySelector<HTMLElement>('#viewport')!;
const overlay = document.querySelector<HTMLElement>('#ui-overlay')!;
const menu = document.querySelector<HTMLElement>('#main-menu')!;
const startup = document.querySelector<HTMLElement>('#startup')!;
const startupError = document.querySelector<HTMLElement>('#startup-error')!;
const startupReload = document.querySelector<HTMLButtonElement>('#startup-reload')!;
startupReload.addEventListener('click', () => window.location.reload());
let resolveLobbyReady!: () => void;
const lobbyReady = new Promise<void>((resolve) => { resolveLobbyReady = resolve; });

function finishStartup() {
  if (!startupError.hidden) return;
  startup.hidden = true;
  menu.hidden = false;
  menu.inert = false;
  resolveLobbyReady();
}

function showStartupError() {
  menu.hidden = true;
  menu.inert = true;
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

let fightersMounted = false;
fightersTrigger.addEventListener('click', () => {
  home.hidden = true;
  fightersScreen.hidden = false;
  if (!fightersMounted) {
    mountPlayers(fightersScreen);
    fightersMounted = true;
  }
  fightersBack.focus({ preventScroll: true });
});

fightersBack.addEventListener('click', () => {
  fightersScreen.hidden = true;
  home.hidden = false;
  fightersTrigger.focus({ preventScroll: true });
});

let arsenal: ReturnType<typeof mountArsenal> | undefined;
let arsenalSession: Promise<RequestArsenal | undefined> | undefined;
let arsenalLoad: AbortController | undefined;

function closeArsenal() {
  if (arsenalLoad) {
    arsenalLoad.abort();
    arsenalLoad = undefined;
    arsenalScreen.inert = false;
    dialogs.hide(false);
  }
  arsenalScreen.hidden = true;
  home.hidden = false;
  arsenalTrigger.focus({ preventScroll: true });
}

async function openArsenal() {
  const view = arsenal ??= mountArsenal(arsenalScreen, showCoinBalance);
  arsenalLoad?.abort();
  view.prepare();
  home.hidden = true;
  arsenalScreen.hidden = false;
  if (!arsenalSession) {
    view.showGuest();
    arsenalBack.focus({ preventScroll: true });
    return;
  }

  const attempt = arsenalLoad = new AbortController();
  arsenalScreen.inert = true;
  dialogs.loading('Загрузка арсенала…', closeArsenal);
  try {
    const request = await arsenalSession;
    attempt.signal.throwIfAborted();
    if (!request) throw Error();
    await view.load(request, attempt.signal);
  } catch {
    if (arsenalLoad === attempt) view.showError();
  } finally {
    if (arsenalLoad === attempt) {
      arsenalLoad = undefined;
      arsenalScreen.inert = false;
      dialogs.hide(false);
      arsenalBack.focus({ preventScroll: true });
    }
  }
}

arsenalTrigger.addEventListener('click', () => void openArsenal());
arsenalBack.addEventListener('click', closeArsenal);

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
  shell.classList.add('menu-open');
  menu.hidden = false;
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
const profileStatus = menu.querySelector<HTMLElement>('#menu-profile-status')!;

function showProfileStatus(message = '') {
  profileStatus.textContent = message;
  profileStatus.hidden = !message;
}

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

const orientation = new OrientationManager(
  shell, viewport, overlay, null, () => {}, (bridge) => {
    if (bridge.status === 'loading') return;
    if (bridge.status !== 'connected') {
      if (startup.hidden || arsenalSession) return;
      if (bridge.status === 'unavailable') showProfileStatus('Не удалось загрузить MAX Bridge');
      finishStartup();
      return;
    }

    const initData = bridge.initData;
    if (initData && requestedInitData === initData) return;
    const profile = bridge.profile;
    showProfile(profile.source === 'guest' ? { source: 'max-unverified' } : profile);
    const apiUrl = import.meta.env.VITE_API_URL?.trim();
    if (!initData || !apiUrl) {
      showProfileStatus(!initData ? 'MAX не передал данные для входа' : 'Сервис входа через MAX недоступен');
      finishStartup();
      return;
    }

    requestedInitData = initData;
    duelInvites = undefined;
    inviteScreenRevision++;
    showProfileStatus();
    const session = arsenalSession = loadPlayer(initData, apiUrl);
    void session.then(() => {
      if (arsenalSession === session) {
        finishStartup();
      }
    });
    if (!arsenalScreen.hidden) void openArsenal();
  },
);
orientation.bridge.ready();

function showProgress(player: { rank?: number | null; xp: number; coins: number }) {
  const rank = menu.querySelector<HTMLElement>('.profile .rank')!;
  rank.hidden = typeof player.rank !== 'number';
  if (typeof player.rank === 'number') {
    rank.textContent = String(player.rank);
    rank.setAttribute('aria-label', `Ранг ${player.rank}`);
  }
  const experience = menu.querySelector<HTMLElement>('.profile .experience')!;
  const goal = Number(experience.getAttribute('aria-valuemax'));
  experience.setAttribute('aria-valuenow', String(Math.min(player.xp, goal)));
  experience.style.setProperty('--experience-ratio', String(Math.min(player.xp / goal, 1)));
  experience.querySelector('span')!.textContent = `${player.xp}/${goal}`;
  showCoinBalance(player.coins);
}

async function openCreatorDuel(entry: DuelEntry) {
  if (pending || !duelInvites || menu.hidden) return;
  const attempt = pending = new AbortController();
  const signal = AbortSignal.any([attempt.signal, AbortSignal.timeout(duelJoinTimeoutMs)]);
  inviteScreenRevision++;
  dialogs.loading('Загрузка дуэли…', () => attempt.abort());
  let network: BattleClient | undefined;
  let battleId: string | undefined;
  try {
    const invites = duelInvites;
    const opened = await invites.open(entry, signal);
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
      dialogs.error(opened.outcome, 'Результат дуэли');
      return;
    }
    if ('current' in opened) {
      dialogs.busyDuel(() => void openCreatorDuel({ id: opened.current }));
      return;
    }
    network = opened.network;
    const battle = network;
    battleId = opened.battleId;
    invites.rememberBattle(opened.battleId);
    const { startOnlineBattle } = await import('../../main');
    await startOnlineBattle(orientation, battle, signal, reopenDuel => {
      if (battle.connectionReplaced) {
        showReplacedDuel(entry, opened.battleId);
        return;
      }
      if (battle.latest?.result) {
        invites.rememberBattle();
        void invites.progress().then(player => {
          if (invites === duelInvites) showProgress(player);
        }).catch(() => dialogs.error('Не удалось обновить профиль. Откройте игру ещё раз.'));
      }
      showLobby();
      if (reopenDuel) {
        void openCreatorDuel({ id: opened.battleId });
        return;
      }
      const current = battle.currentBattle;
      if (current) dialogs.busyDuel(() => void openCreatorDuel({ id: current }));
    });
    if (battle.connectionReplaced) showReplacedDuel(entry, opened.battleId);
    else hideLobby();
  } catch (error) {
    network?.dispose();
    if (error instanceof DuelConnectionReplaced || network?.connectionReplaced) showReplacedDuel(entry, battleId);
    else if (attempt.signal.aborted) dialogs.hide();
    else dialogs.error(duelErrorText(error, 'Не удалось открыть дуэль. Откройте игру ещё раз.'));
  } finally {
    pending = undefined;
    queueMicrotask(handleDuelLaunch);
  }
}

const inviteFriend = modes.querySelector<HTMLButtonElement>('#duel-invite')!;
let inviteScreenRevision = 0;
let observedStart: (string | null | undefined)[] = [];
let queuedStart: string | undefined;
const replacedDuelLaunches = new Set<string>();

function showReplacedDuel(entry: DuelEntry, battleId?: string) {
  const id = battleId ?? ('id' in entry ? entry.id : undefined);
  observedStart = duelLaunchParams();
  replacedDuelLaunches.clear();
  for (const start of observedStart) {
    if (start) replacedDuelLaunches.add(start);
  }
  if (id) replacedDuelLaunches.add('play_' + id);
  if ('code' in entry) {
    replacedDuelLaunches.add(entry.code);
    replacedDuelLaunches.add('accept_' + entry.code);
  }
  queuedStart = undefined;
  closeModes(false);
  showLobby();
  dialogs.duelConnectionReplaced(new DuelConnectionReplaced().message, showLobby);
}

function duelErrorText(error: unknown, fallback: string) {
  if (error instanceof DuelInviteError) return error.message;
  if (error instanceof Error &&
      error.message === invalidDuelInvite) return error.message;
  return fallback;
}

function duelLaunchParams() {
  return [
    new URLSearchParams(orientation.bridge.initData).get('start_param'),
    orientation.bridge.startParam,
    new URLSearchParams(location.search).get('WebAppStartParam'),
  ];
}

function readDuelLaunch() {
  const values = duelLaunchParams();
  const changed = values.find((value, index) => value && value !== observedStart[index] && !replacedDuelLaunches.has(value));
  if (changed) queuedStart = changed;
  observedStart = values;
}

function handleDuelLaunch() {
  if (!duelInvites) return;
  readDuelLaunch();
  if (!queuedStart || menu.hidden || pending || inviteFriend.disabled) return;
  const start = queuedStart;
  queuedStart = undefined;
  const code = start.startsWith('accept_') ? start.slice(7) : start;
  const id = start.startsWith('play_') ? start.slice(5) : undefined;
  if (duelInviteCodePattern.test(code)) void openCreatorDuel({ code });
  else if (id && duelIdPattern.test(id)) void openCreatorDuel({ id });
  else dialogs.error(invalidDuelInvite);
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
  inviteFriend.disabled = true;
  let shared = false;
  try {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const code = 'duel_' + Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    // MAX checks the gesture. Call shareMaxContent before awaiting anything.
    const share = orientation.bridge.shareDuelInvite(code);
    if (!share) throw Error();
    const { status } = await share;
    if (status !== 'shared') return;
    shared = true;
    const battleId = await invites.registerShared(code);
    if (isCurrent()) dialogs.inviteSent(() => void openCreatorDuel({ id: battleId }), () => closeModes());
  } catch (error) {
    if (isCurrent()) {
      if (shared) {
        const detail = duelErrorText(error, 'Сервер не подтвердил регистрацию.');
        dialogs.error(`Не удалось зарегистрировать отправленное приглашение. ${detail}`);
      } else {
        dialogs.error('Не удалось открыть окно приглашения MAX. Попробуйте ещё раз.');
      }
    }
  } finally {
    inviteFriend.disabled = false;
    if (isCurrent()) handleDuelLaunch();
  }
});

async function loadPlayer(initData: string, apiUrl: string): Promise<RequestArsenal | undefined> {
  showCoinBalance();
  let failure = 'Не удалось войти через MAX';
  function unavailable(message: string) {
    if (!duelLaunchParams().some(Boolean)) {
      showStartupError();
      return;
    }
    showProfileStatus(message);
    void lobbyReady.then(() => {
      if (requestedInitData === initData && !menu.hidden) dialogs.error(message);
    });
  }
  try {
    const endpoint = new URL('/api/auth/max', apiUrl);
    const headers = new Headers({ 'Content-Type': 'text/plain' });
    if (endpoint.hostname.endsWith('.ngrok-free.dev') || endpoint.hostname.endsWith('.ngrok-free.app')) {
      headers.set('ngrok-skip-browser-warning', 'true');
    }
    const login = await fetch(endpoint, { method: 'POST', headers, body: initData, credentials: 'omit',
      signal: AbortSignal.timeout(8000) });
    if (requestedInitData !== initData) return;
    if (login.status === 403) {
      showProfileStatus('Аккаунт заблокирован');
      return;
    }
    if (login.status >= 500) {
      unavailable('Сервис входа через MAX временно недоступен.');
      return;
    }
    if (!login.ok) {
      showProfileStatus(login.status === 401 ? 'Данные входа MAX недействительны' : failure);
      return;
    }
    const session = await login.json() as { accessToken?: string };
    if (requestedInitData !== initData) return;
    if (!session.accessToken) throw Error();
    failure = 'Не удалось загрузить игровой профиль';
    headers.delete('Content-Type');
    headers.set('Authorization', `Bearer ${session.accessToken}`);
    const response = await fetch(new URL('/api/player', apiUrl), { headers, credentials: 'omit',
      signal: AbortSignal.timeout(8000) });
    if (requestedInitData !== initData) return;
    if (response.status === 403) {
      showProfileStatus('Аккаунт заблокирован');
      return;
    }
    if (response.status >= 500) {
      unavailable('Сервис игрового профиля временно недоступен.');
      return;
    }
    if (!response.ok) {
      showProfileStatus(failure);
      return;
    }
    const player = await response.json() as { id: string; nickname: string; avatarUrl: string | null;
      rank?: number | null; xp: number; coins: number };
    if (requestedInitData !== initData) return;
    duelInvites = new DuelInvites(apiUrl, headers, player.id);
    const invites = duelInvites;
    observedStart = [];
    void lobbyReady.then(async () => {
      if (invites !== duelInvites) return;
      readDuelLaunch();
      if (queuedStart) {
        handleDuelLaunch();
        return;
      }
      try {
        const id = await invites.resume();
        if (id && invites === duelInvites && !observedStart.some(Boolean) && !replacedDuelLaunches.has('play_' + id)) {
          await openCreatorDuel({ id });
        }
      } catch (error) {
        if (invites === duelInvites) dialogs.error(duelErrorText(error, 'Не удалось открыть дуэль.'));
      }
    });
    showProfile({ source: 'max-verified', firstName: player.nickname, photoUrl: player.avatarUrl ?? undefined });
    showProgress(player);
    return (purchase, signal) => {
      const requestHeaders = new Headers(headers);
      if (purchase) requestHeaders.set('Content-Type', 'application/json');
      const timeout = AbortSignal.timeout(8000);
      return fetch(new URL(purchase ? '/api/player/arsenal/purchase' : '/api/player/arsenal', apiUrl), {
        method: purchase ? 'POST' : 'GET',
        headers: requestHeaders,
        body: purchase ? JSON.stringify(purchase) : undefined,
        credentials: 'omit',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    };
  } catch {
    if (requestedInitData === initData) unavailable(failure + '. Проверьте соединение и откройте игру снова.');
  }
}

const missions = modes.querySelectorAll<HTMLButtonElement>('[data-difficulty]');

async function playMission(difficulty: BotDifficulty, mapId?: MapId) {
  if (pending || close.disabled) return;
  close.disabled = true;
  for (const button of missions) button.disabled = true;
  dialogs.loading('Загрузка миссии…');
  try {
    const { startMission } = await import('../../main');
    await startMission(orientation, difficulty, () => showLobby(), (nextMapId) => {
      showLobby();
      void playMission(difficulty, nextMapId);
    }, mapId);
    hideLobby();
  } catch (error) {
    dialogs.error('Не удалось запустить бой. Попробуйте ещё раз.');
    console.error(error);
  } finally {
    close.disabled = false;
    for (const button of missions) button.disabled = false;
  }
}

for (const button of missions) {
  const difficulty = button.dataset.difficulty as BotDifficulty;
  button.addEventListener('click', () => void playMission(difficulty));
}
