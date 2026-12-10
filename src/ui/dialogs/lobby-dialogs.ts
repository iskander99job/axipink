import './dialogs.css';
import { keepDialogFocus } from './focus';

const layer = document.querySelector<HTMLElement>('#lobby-popup-layer')!;
const loading = layer.querySelector<HTMLElement>('#lobby-loading')!;
const search = layer.querySelector<HTMLElement>('#lobby-search')!;
const error = layer.querySelector<HTMLElement>('#lobby-error')!;
const loadingStatus = loading.querySelector<HTMLElement>('#loading-status')!;
const errorMessage = error.querySelector<HTMLElement>('#error-message')!;
const loadingCancel = loading.querySelector<HTMLButtonElement>('button')!;
const searchCancel = search.querySelector<HTMLButtonElement>('.popup-cancel')!;
const acknowledge = error.querySelector<HTMLButtonElement>('button')!;

export function createLobbyDialogs(modes: HTMLDialogElement) {
  const openDuel = error.querySelector<HTMLButtonElement>('#popup-open-duel')!;
  let onDismiss: (() => void) | undefined;
  let previousFocus: HTMLElement | null = null;

  function show(panel: HTMLElement, focus: HTMLElement, dismiss?: () => void) {
    if (layer.hidden) previousFocus = modes.contains(document.activeElement)
      ? document.activeElement as HTMLElement : null;
    layer.hidden = false;
    loading.hidden = panel !== loading;
    search.hidden = panel !== search;
    error.hidden = panel !== error;
    modes.inert = true;
    onDismiss = dismiss;
    focus.focus({ preventScroll: true });
  }

  function hide(restoreFocus = true) {
    if (layer.hidden) return;
    layer.hidden = true;
    modes.inert = false;
    onDismiss = undefined;
    if (restoreFocus && modes.open) {
      const fallback = modes.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')!;
      (previousFocus?.matches(':disabled') ? fallback : previousFocus ?? fallback).focus({ preventScroll: true });
    }
    previousFocus = null;
  }

  const dismiss = () => onDismiss?.();
  loadingCancel.onclick = searchCancel.onclick = acknowledge.onclick = dismiss;
  layer.onkeydown = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      dismiss();
    } else {
      keepDialogFocus(event, layer);
    }
  };

  return {
    acceptedDuels(duels: { id: string; name: string }[], open: (id: string) => void) {
      this.error(duels.length === 1 ? duels[0].name + ' принимает ваш вызов.' : 'Выберите соперника.', 'Приглашение принято');
      acknowledge.textContent = 'Закрыть';
      for (const duel of duels) {
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.acceptedDuel = '';
        button.textContent = duels.length === 1 ? 'Открыть дуэль' : duel.name;
        button.onclick = () => { hide(false); open(duel.id); };
        openDuel.after(button);
      }
    },
    busyDuel(open: () => void) {
      this.error('У вас уже идёт бой.', 'Дуэль');
      openDuel.textContent = 'Вернуться в текущий бой';
      openDuel.hidden = false;
      openDuel.onclick = () => { hide(false); open(); };
    },
    inviteSent(open: () => void, close: () => void) {
      this.error('Когда игрок примет или не примет приглашение, бот отправит вам сообщение.', 'Приглашение отправлено');
      openDuel.textContent = 'Открыть дуэль';
      acknowledge.textContent = 'Закрыть';
      openDuel.hidden = false;
      openDuel.onclick = () => { hide(false); open(); };
      onDismiss = () => { hide(false); close(); };
    },
    loading(message: string, cancel?: () => void) {
      loadingStatus.textContent = message;
      loadingCancel.hidden = !cancel;
      show(loading, cancel ? loadingCancel : loading, cancel);
    },
    search(message: string, cancel: () => void) {
      search.querySelector<HTMLElement>('#lan-status')!.textContent = message;
      show(search, searchCancel, cancel);
    },
    error(message: string, title = 'Ошибка') {
      error.querySelector<HTMLElement>('#error-title')!.textContent = title;
      error.querySelector<SVGElement>('.error-art')!.style.display = title === 'Ошибка' ? '' : 'none';
      acknowledge.textContent = 'Понятно';
      error.querySelectorAll('[data-accepted-duel]').forEach(button => button.remove());
      openDuel.hidden = true;
      openDuel.onclick = null;
      errorMessage.textContent = message;
      show(error, acknowledge, () => hide());
    },
    hide,
    get active() { return !layer.hidden; },
  };
}
