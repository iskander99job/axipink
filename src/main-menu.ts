import { inviteIdPattern, inviteParam, lanResumeKey, recoveryKeyParam } from './network/protocol';
import type { LanEntry } from './network/lan-client';
import type { BotDifficulty } from './battle/bot-config';
import { OrientationManager } from './platform/orientation-manager';
import type { UserProfile } from './platform/user-profile';
import './style.css';
import './main-menu.css';

const shell = document.querySelector<HTMLElement>('#game-shell')!;
const viewport = document.querySelector<HTMLElement>('#viewport')!;
const overlay = document.querySelector<HTMLElement>('#ui-overlay')!;
const menu = document.querySelector<HTMLElement>('#main-menu')!;
const home = menu.querySelector<HTMLElement>('#menu-home')!;
let activeScreen = home;

function showScreen(screen: HTMLElement) {
  activeScreen.hidden = true;
  screen.hidden = false;
  activeScreen = screen;
  screen.querySelector('h1')?.focus({ preventScroll: true });
}

for (const button of menu.querySelectorAll<HTMLButtonElement>('[data-screen]')) {
  const nextScreen = menu.querySelector<HTMLElement>(`#menu-${button.dataset.screen}`)!;
  button.addEventListener('click', () => showScreen(nextScreen));
}

const profileName = menu.querySelector<HTMLElement>('#menu-profile-name')!;
const profileInitials = menu.querySelector<HTMLElement>('#menu-profile-initials')!;
let avatar: HTMLImageElement | undefined;

function showProfile(profile: UserProfile) {
  const names = [profile.firstName, profile.lastName].filter((part) => part !== undefined);
  const name = names.join(' ') || profile.username ||
    (profile.source === 'guest' ? 'Гость' : 'Пользователь MAX');
  profileName.textContent = name;
  profileInitials.textContent = (names.length ? names : [name])
    .map((part) => Array.from(part)[0] ?? '').join('').toUpperCase();

  avatar?.remove();
  avatar = undefined;
  profileInitials.hidden = false;
  if (!profile.photoUrl) return;
  const photo = document.createElement('img');
  photo.alt = '';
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

const orientation = new OrientationManager(
  shell, viewport, overlay, null, () => {}, (bridge) => showProfile(bridge.profile),
);
orientation.bridge.ready();

const missions = menu.querySelectorAll<HTMLButtonElement>('[data-difficulty]');
const back = menu.querySelector<HTMLButtonElement>('#menu-missions .menu-back')!;
const status = document.querySelector<HTMLElement>('#mission-status')!;

async function playMission(difficulty: BotDifficulty) {
  back.disabled = true;
  for (const button of missions) button.disabled = true;
  status.hidden = false;
  status.textContent = 'Загрузка боя…';
  try {
    const { startMission } = await import('./main');
    await startMission(orientation, difficulty, () => {
      shell.classList.add('menu-open');
      menu.hidden = false;
      showScreen(home);
    });
    shell.classList.remove('menu-open');
    menu.hidden = true;
    status.hidden = true;
  } catch (error) {
    status.textContent = 'Не удалось запустить бой. Попробуйте ещё раз.';
    console.error(error);
  } finally {
    back.disabled = false;
    for (const button of missions) button.disabled = false;
  }
}
for (const button of missions) {
  const difficulty = button.dataset.difficulty as BotDifficulty;
  button.addEventListener('click', () => void playMission(difficulty));
}

if (import.meta.env.DEV) {
  const match = menu.querySelector<HTMLButtonElement>('#lan-match')!;
  const matchLabel = menu.querySelector<HTMLElement>('#lan-match-label')!;
  const invite = menu.querySelector<HTMLButtonElement>('#lan-invite')!;
  const inviteLabel = menu.querySelector<HTMLElement>('#lan-invite-label')!;
  const invitation = menu.querySelector<HTMLElement>('#lan-invitation')!;
  const inviteUrl = menu.querySelector<HTMLInputElement>('#lan-invite-url')!;
  const copy = menu.querySelector<HTMLButtonElement>('#lan-copy')!;
  const matchStatus = menu.querySelector<HTMLElement>('#lan-status')!;
  const duels = menu.querySelector<HTMLElement>('#menu-duels')!;
  let pending: AbortController | undefined;
  match.disabled = invite.disabled = false;
  menu.querySelector<HTMLElement>('#lan-soon')!.hidden = true;
  menu.querySelector<HTMLElement>('#lan-invite-soon')!.hidden = true;
  duels.querySelector('.menu-back')?.addEventListener('click', () => pending?.abort());

  copy.addEventListener('click', async () => {
    const attempt = pending;
    const url = inviteUrl.value;
    try {
      if (navigator.clipboard) await navigator.clipboard.writeText(url);
      else {
        inviteUrl.select();
        if (!document.execCommand('copy')) throw Error('Буфер обмена недоступен.');
      }
      if (pending === attempt && !attempt?.signal.aborted) copy.textContent = 'Ссылка скопирована';
    } catch {
      if (pending !== attempt || attempt?.signal.aborted) return;
      inviteUrl.select();
      copy.textContent = 'Скопируйте выделенную ссылку';
    }
  });

  async function playLan(entry: LanEntry) {
    if (pending) {
      pending.abort();
      return;
    }
    const attempt = pending = new AbortController();
    const { signal } = attempt;
    match.disabled = entry.type !== 'random';
    invite.disabled = entry.type !== 'invite';
    if (entry.type === 'random') matchLabel.textContent = 'Отменить поиск';
    if (entry.type === 'invite') inviteLabel.textContent = 'Отменить приглашение';
    matchStatus.hidden = false;
    matchStatus.textContent = 'Подключение к локальному серверу…';
    let network: Awaited<ReturnType<typeof import('./network/lan-client')['joinLan']>> | undefined;
    try {
      const { joinLan } = await import('./network/lan-client');
      network = await joinLan(signal, entry);
      if (network.inviteId) {
        const url = new URL(location.href);
        url.searchParams.set(inviteParam, network.inviteId);
        inviteUrl.value = url.href;
        copy.textContent = 'Скопировать ссылку';
        invitation.hidden = false;
      }
      matchStatus.textContent = entry.type === 'resume' ? 'Восстановление боя…' : 'Ожидание второго игрока…';
      const { startLanBattle } = await import('./main');
      await startLanBattle(orientation, network, signal, () => {
        shell.classList.add('menu-open');
        menu.hidden = false;
        showScreen(duels);
      });
      shell.classList.remove('menu-open');
      menu.hidden = true;
      matchStatus.hidden = true;
      if (entry.type === 'link' || entry.type === 'resume') {
        const url = new URL(location.href);
        if (url.searchParams.has(inviteParam)) {
          url.searchParams.delete(inviteParam);
          const fragment = new URLSearchParams(url.hash.slice(1));
          if (fragment.has(recoveryKeyParam)) {
            fragment.delete(recoveryKeyParam);
            url.hash = fragment.toString();
          }
          history.replaceState(history.state, '', url);
        }
      }
    } catch (error) {
      const disconnected = network?.disconnected;
      network?.dispose();
      matchStatus.hidden = signal.aborted;
      if (!signal.aborted) {
        const { InviteError } = await import('./network/lan-client');
        const expiry = inviteIdPattern.exec(network?.inviteId ?? (entry.type === 'link' ? entry.id : ''));
        if (error instanceof InviteError) matchStatus.textContent = error.message;
        else if (disconnected && expiry && Date.now() >= Number(expiry[1])) {
          matchStatus.textContent = 'Срок действия приглашения истёк.';
        } else {
          matchStatus.textContent = 'Не удалось начать бой. Проверьте локальный сервер и попробуйте снова.';
          console.error(error);
        }
      }
    } finally {
      pending = undefined;
      invitation.hidden = true;
      inviteUrl.value = '';
      match.disabled = invite.disabled = false;
      matchLabel.textContent = 'Случайный подбор';
      inviteLabel.textContent = 'Пригласить друга';
    }
  }
  match.addEventListener('click', () => void playLan({ type: savedLanToken() ? 'resume' : 'random' }));
  invite.addEventListener('click', () => void playLan({ type: 'invite' }));

  function savedLanToken() {
    try { return sessionStorage.getItem(lanResumeKey); } catch { return null; }
  }

  const url = new URL(location.href);
  const id = url.searchParams.get(inviteParam);
  const recoveryKey = new URLSearchParams(url.hash.slice(1)).get(recoveryKeyParam) ?? undefined;
  const token = savedLanToken();
  if (id !== null && recoveryKey && !token?.startsWith(`${id}:`)) {
    showScreen(duels);
    void playLan({ type: 'link', id, recoveryKey });
  } else if (token) {
    showScreen(duels);
    void playLan({ type: 'resume' });
  } else if (id !== null) {
    showScreen(duels);
    void playLan({ type: 'link', id });
  }
  window.addEventListener('online', () => {
    if (!pending && !menu.hidden && savedLanToken()) {
      showScreen(duels);
      void playLan({ type: 'resume' });
    }
  });
}
