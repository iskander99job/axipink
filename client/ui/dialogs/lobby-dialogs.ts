import './dialogs.css';
import { interruptedDuelMessage } from '../../../shared/game/network/duel-config';
import { keepDialogFocus } from './focus';

const layer = document.querySelector<HTMLElement>('#lobby-popup-layer')!;
const loading = layer.querySelector<HTMLElement>('#lobby-loading')!;
const error = layer.querySelector<HTMLElement>('#lobby-error')!;
const loadingStatus = loading.querySelector<HTMLElement>('#loading-status')!;
const errorMessage = error.querySelector<HTMLElement>('#error-message')!;
const loadingCancel = loading.querySelector<HTMLButtonElement>('button')!;
const acknowledge = error.querySelector<HTMLButtonElement>('#popup-acknowledge')!;

export function createLobbyDialogs(modes: HTMLDialogElement) {
  const openDuel = error.querySelector<HTMLButtonElement>('#popup-open-duel')!;
  const switchDuel = error.querySelector<HTMLButtonElement>('#popup-switch-duel')!;
  let onDismiss: (() => void) | undefined;
  let previousFocus: HTMLElement | null = null;

  function show(panel: HTMLElement, focus: HTMLElement, dismiss?: () => void) {
    if (layer.hidden) previousFocus = modes.contains(document.activeElement)
      ? document.activeElement as HTMLElement : null;
    layer.hidden = false;
    loading.hidden = panel !== loading;
    error.hidden = panel !== error;
    modes.inert = true;
    onDismiss = dismiss;
    focus.focus({ preventScroll: true });
  }

  function hide(restoreFocus = true) {
    if (layer.hidden) return;
    layer.hidden = true;
    switchDuel.onclick = null;
    openDuel.onclick = null;
    modes.inert = false;
    onDismiss = undefined;
    if (restoreFocus && modes.open) {
      const fallback = modes.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')!;
      (previousFocus?.matches(':disabled') ? fallback : previousFocus ?? fallback).focus({ preventScroll: true });
    }
    previousFocus = null;
  }

  const dismiss = () => onDismiss?.();
  loadingCancel.onclick = acknowledge.onclick = dismiss;
  layer.onkeydown = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      dismiss();
    } else {
      keepDialogFocus(event, layer);
    }
  };

  return {
    duelAlreadyOpen(message: string, close: () => void) {
      this.error(message, 'Поединок уже открыт');
      acknowledge.textContent = 'В главное меню';
      onDismiss = () => { hide(false); close(); };
    },
    duelInterrupted(close: () => void) {
      this.error(interruptedDuelMessage, 'Поединок прерван');
      acknowledge.textContent = 'В главное меню';
      onDismiss = () => { hide(false); close(); };
    },
    retryDuel(message: string, retry: () => void) {
      this.error(message);
      openDuel.textContent = 'Повторить';
      openDuel.hidden = false;
      openDuel.onclick = () => { hide(false); retry(); };
    },
    busyDuel(open: () => void, surrender: () => void) {
      this.error('Если вы сдадитесь, вам засчитают поражение в текущем бою.', 'У вас уже идёт бой');
      openDuel.textContent = 'Вернуться в бой';
      openDuel.hidden = false;
      openDuel.onclick = () => { hide(false); open(); };
      switchDuel.hidden = false;
      switchDuel.onclick = () => { hide(false); surrender(); };
      switchDuel.after(acknowledge);
      acknowledge.textContent = 'Отмена';
      acknowledge.classList.add('popup-cancel');
      openDuel.focus({ preventScroll: true });
    },
    inviteReady(send: () => void, cancel: () => void) {
      this.error('Выберите друга в MAX, чтобы отправить ссылку на дуэль.', 'Приглашение готово');
      openDuel.textContent = 'Отправить в MAX';
      openDuel.hidden = false;
      acknowledge.textContent = 'Отмена';
      acknowledge.classList.add('popup-cancel');
      openDuel.after(acknowledge);
      openDuel.onclick = () => { hide(false); send(); };
      onDismiss = () => { hide(); cancel(); };
      openDuel.focus({ preventScroll: true });
    },
    inviteSent(open: () => void, close: () => void) {
      this.error('Нажмите «Играть», чтобы открыть дуэль сейчас и дождаться друга. Или вернитесь к дуэли позже по ссылке из мессенджера.', 'Приглашение отправлено');
      openDuel.textContent = 'Играть';
      acknowledge.classList.add('popup-cancel');
      openDuel.after(acknowledge);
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
    error(message: string, title = 'Ошибка') {
      error.querySelector<HTMLElement>('#error-title')!.textContent = title;
      error.querySelector<SVGElement>('.error-art')!.style.display = title === 'Ошибка' ? '' : 'none';
      acknowledge.textContent = 'Понятно';
      acknowledge.classList.remove('popup-cancel');
      openDuel.before(acknowledge);
      openDuel.hidden = true;
      openDuel.onclick = null;
      switchDuel.hidden = true;
      switchDuel.onclick = null;
      errorMessage.textContent = message;
      show(error, acknowledge, () => hide());
    },
    hide,
    get active() { return !layer.hidden; },
  };
}
