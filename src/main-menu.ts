import { InviteError, inviteLifetimeMs, inviteRoomIdPattern, SessionTransferredError } from './network/protocol';
import { ownedLanToken, savedLanToken } from './network/lan-resume';
import type { LanMatch } from './network/lan-client';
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
  const matchStatus = menu.querySelector<HTMLElement>('#lan-status')!;
  const share = menu.querySelector<HTMLElement>('#lan-invite-share')!;
  const link = menu.querySelector<HTMLInputElement>('#lan-invite-link')!;
  const copy = menu.querySelector<HTMLButtonElement>('#lan-copy-invite')!;
  const copyStatus = menu.querySelector<HTMLElement>('#lan-copy-status')!;
  const duels = menu.querySelector<HTMLElement>('#menu-duels')!;
  let pending: AbortController | undefined;
  let sessionTransferred = false;
  match.disabled = invite.disabled = false;
  menu.querySelector<HTMLElement>('#lan-soon')!.hidden = true;
  menu.querySelector<HTMLElement>('#lan-invite-soon')!.hidden = true;
  duels.querySelector('.menu-back')?.addEventListener('click', () => {
    pending?.abort();
    clearInviteUrl();
    matchStatus.hidden = true;
  });

  function clearInviteUrl() {
    const url = new URL(location.href);
    if (!url.searchParams.has('invite')) return;
    url.searchParams.delete('invite');
    history.replaceState(history.state, '', url);
  }

  copy.addEventListener('click', async () => {
    const invitation = link.value;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(invitation);
      } else {
        // Clipboard API is unavailable on the HTTP addresses used for LAN play.
        link.focus();
        link.select();
        if (!document.execCommand('copy')) throw Error();
      }
      if (link.value === invitation) copyStatus.textContent = 'Ссылка скопирована.';
    } catch {
      if (link.value !== invitation) return;
      link.focus();
      link.select();
      copyStatus.textContent = 'Скопируйте выделенную ссылку вручную.';
    }
  });

  async function playLan(selection: LanMatch) {
    if (pending) {
      pending.abort();
      return;
    }
    sessionTransferred = false;
    const attempt = pending = new AbortController();
    const { signal } = attempt;
    const creating = selection.type === 'create';
    const joining = selection.type === 'invite';
    if (!joining) clearInviteUrl();
    match.disabled = creating || joining;
    invite.disabled = !creating;
    if (creating) inviteLabel.textContent = 'Отменить приглашение';
    else if (!joining) matchLabel.textContent = 'Отменить поиск';
    matchStatus.hidden = false;
    matchStatus.textContent = creating ? 'Создание приглашения…' : 'Подключение к локальному серверу…';
    let network: Awaited<ReturnType<typeof import('./network/lan-client')['joinLan']>> | undefined;
    try {
      const { joinLan } = await import('./network/lan-client');
      network = await joinLan(signal, selection);
      const hosting = !network.info.started && network.info.slot === 0 && inviteRoomIdPattern.test(network.roomId);
      if (hosting) {
        match.disabled = true;
        invite.disabled = false;
        inviteLabel.textContent = 'Отменить приглашение';
        const url = new URL(location.href);
        url.searchParams.set('invite', network.roomId);
        link.value = url.href;
        share.hidden = false;
      }
      matchStatus.textContent = network.info.started ? 'Восстановление боя…' :
        hosting ? `Ожидание друга. Ссылка действует до ${inviteLifetimeMs / 60_000} минут.` : 'Ожидание второго игрока…';
      const { startLanBattle } = await import('./main');
      await startLanBattle(orientation, network, signal, () => {
        shell.classList.add('menu-open');
        menu.hidden = false;
        showScreen(duels);
      });
      if (joining) clearInviteUrl();
      shell.classList.remove('menu-open');
      menu.hidden = true;
      matchStatus.hidden = true;
    } catch (error) {
      if (error instanceof SessionTransferredError) sessionTransferred = true;
      network?.dispose();
      matchStatus.hidden = signal.aborted;
      if (!signal.aborted) {
        matchStatus.textContent = error instanceof InviteError ? error.message :
          'Не удалось начать бой. Проверьте локальный сервер и попробуйте снова.';
        if (!(error instanceof InviteError)) console.error(error);
      }
    } finally {
      pending = undefined;
      match.disabled = invite.disabled = false;
      matchLabel.textContent = 'Случайный подбор';
      inviteLabel.textContent = 'Пригласить друга';
      share.hidden = true;
      link.value = '';
      copyStatus.textContent = '';
    }
  }

  match.addEventListener('click', () => void playLan({ type: savedLanToken() ? 'resume' : 'random' }));
  invite.addEventListener('click', () => void playLan({ type: 'create' }));

  const roomId = new URL(location.href).searchParams.get('invite');
  if (roomId !== null || savedLanToken()) {
    showScreen(duels);
    void playLan(roomId !== null ? { type: 'invite', roomId } : { type: 'resume' });
  }
  window.addEventListener('online', () => {
    const inviteRoomId = new URL(location.href).searchParams.get('invite');
    if (sessionTransferred || pending || menu.hidden || back.disabled) return;
    const token = ownedLanToken(inviteRoomId ?? undefined);
    if (!token) return;
    showScreen(duels);
    void playLan(inviteRoomId !== null ? { type: 'invite', roomId: inviteRoomId, token } : { type: 'resume', token });
  });
}
