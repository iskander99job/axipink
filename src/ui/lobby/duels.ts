import type { LobbyDuel } from '../../network/duel-invites';
import { keepDialogFocus } from '../dialogs/focus';

export function mountDuels(home: HTMLElement, share: (code: string) => Promise<void>) {
  const block = home.querySelector<HTMLElement>('#my-duels')!;
  const all = block.querySelector<HTMLButtonElement>('#show-all-duels')!;
  const dialog = document.querySelector<HTMLDialogElement>('#all-duels')!;
  const preview = block.querySelector<HTMLElement>('.duel-list')!;
  const list = dialog.querySelector<HTMLElement>('.duel-list')!;
  const close = dialog.querySelector<HTMLButtonElement>('button')!;
  let lastView: string | undefined;
  let sharing = false;

  all.onclick = () => {
    home.inert = true;
    dialog.show();
    close.focus();
  };
  function dismiss() {
    dialog.close();
    home.inert = false;
    (all.hidden ? home.querySelector<HTMLButtonElement>('.play')! : all).focus();
  }
  close.onclick = dismiss;
  dialog.onkeydown = event => {
    if (event.key === 'Escape') { event.preventDefault(); dismiss(); }
    else keepDialogFocus(event, dialog);
  };

  function row(duel: LobbyDuel, minutes: number, full: boolean) {
    const entry = document.createElement(duel.code ? 'button' : 'div');
    entry.className = 'duel-row';
    const portrait = document.createElement('span');
    portrait.className = 'duel-portrait';
    portrait.textContent = duel.code ? '↗' : duel.nickname?.slice(0, 1) || '•';
    if (duel.avatarUrl && /^https?:\/\//i.test(duel.avatarUrl)) {
      const photo = document.createElement('img');
      photo.src = duel.avatarUrl;
      photo.alt = '';
      photo.onerror = () => photo.remove();
      portrait.append(photo);
    }
    const label = document.createElement('span');
    const name = document.createElement('strong');
    name.textContent = duel.nickname ?? 'Приглашение';
    const status = document.createElement('small');
    status.textContent = duel.code ? 'Ждём принятия' : 'Вызов принят';
    if (duel.code && full) status.textContent += ` · Осталось ${minutes} мин`;
    label.append(name, status);
    entry.append(portrait, label);
    if (entry instanceof HTMLButtonElement && duel.code) {
      const code = duel.code;
      entry.type = 'button';
      entry.setAttribute('aria-label', 'Отправить приглашение повторно. ' + status.textContent);
      entry.onclick = async () => {
        if (sharing) return;
        sharing = true;
        try { await share(code); } finally { sharing = false; }
      };
    }
    return entry;
  }

  return (duels: LobbyDuel[]) => {
    const active = duels.map(duel => ({ duel, minutes: duel.code
      ? Math.ceil((Date.parse(duel.expiresAt) - Date.now()) / 60000) : 0 }))
      .filter(({ duel, minutes }) => !duel.code || minutes > 0);
    const signature = JSON.stringify(active);
    if (lastView === signature) return;
    lastView = signature;
    block.hidden = !active.length;
    all.hidden = active.length <= 3;
    preview.replaceChildren(...active.slice(0, 3).map(({ duel, minutes }) => row(duel, minutes, false)));
    list.replaceChildren(...active.map(({ duel, minutes }) => row(duel, minutes, true)));
    if (!active.length && dialog.open) dismiss();
  };
}
