import { fighterImage } from '../../fighter-assets';
import { starterFighter, type RequestFighters } from '../../network/fighters-api';
import type { FighterSelection, FightersState } from '../../../shared/api/fighters';
import { mountCatalog } from '../shared/catalog';

const configs = import.meta.glob<{
  name: string;
  description: string;
  props: Record<string, { name: string; value: number }>;
}>('../../../assets/characters/*/config.json', { eager: true, import: 'default' });

const errors: Record<string, string> = {
  fighter_required: 'Сначала купите бойца.',
  skin_required: 'Сначала купите скин.',
  insufficient_coins: 'Недостаточно монет.',
  rank_required: 'Требуется более высокий ранг.',
};

type Fighter = FightersState['fighters'][number];

export function mountPlayers(screen: HTMLElement, updateLobby: (fighter: FighterSelection, coins: number) => void) {
  const name = screen.querySelector<HTMLElement>('#players-character-name')!;
  const info = screen.querySelector<HTMLElement>('#players-character-info')!;
  const preview = screen.querySelector<HTMLImageElement>('#fighter-preview')!;
  const options = screen.querySelector<HTMLElement>('#fighter-skin-options')!;
  const requirement = screen.querySelector<HTMLElement>('#fighters-requirement')!;
  const button = screen.querySelector<HTMLButtonElement>('#fighters-action')!;
  const label = screen.querySelector<HTMLElement>('#fighters-action-label')!;
  const price = screen.querySelector<HTMLElement>('#fighters-price')!;
  const balance = screen.querySelector<HTMLOutputElement>('#fighters-coin-balance')!;
  const loadError = screen.querySelector<HTMLElement>('#fighters-load-error')!;
  const content = screen.querySelectorAll<HTMLElement>('[data-fighters-content]');
  let catalog: AbortController | undefined;
  let updateCardImages: ((fighters: Fighter[]) => void) | undefined;
  let request: RequestFighters | undefined;
  let state: FightersState | undefined;
  let fighter: Fighter | undefined;
  let skinNumber = 1;
  let pending: Promise<void> | undefined;
  let message = '';

  function render() {
    if (!fighter) return;
    if (state) fighter = state.fighters.find(({ fighter_key }) => fighter_key === fighter?.fighter_key) ?? fighter;
    const { fighter_key: fighterKey, skins, selected_skin: saved } = fighter;
    const config = configs[`../../../assets/characters/${fighterKey}/config.json`];
    const skin = skins.find(({ number }) => number === skinNumber) ?? skins[0];
    name.textContent = fighter.name;
    info.textContent = config.description;
    preview.src = fighterImage({ fighterKey, skin: skin.number }, 'lobby');
    preview.alt = skin.name;
    for (const row of screen.querySelectorAll<HTMLElement>('[data-stat]')) {
      const prop = config.props[row.dataset.stat!];
      row.hidden = !prop;
      if (!prop) continue;
      row.querySelector('dt span')!.textContent = prop.name;
      row.querySelector('dd')!.textContent = String(prop.value);
    }

    options.replaceChildren(...skins.map(({ number, name: skinName }) => {
      const option = document.createElement('button');
      option.type = 'button';
      option.textContent = `Скин ${number}`;
      option.title = skinName;
      option.setAttribute('aria-pressed', String(number === skin.number));
      if (number === saved) {
        option.setAttribute('aria-current', 'step');
        const current = document.createElement('small');
        current.textContent = 'Текущий';
        option.append(current);
      }
      option.onclick = () => {
        skinNumber = number;
        message = '';
        render();
        options.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus();
      };
      return option;
    }));

    const current = state?.selected.fighterKey === fighterKey && state.selected.skin === skin.number;
    const offer = skin.number === 1 ? fighter : skin;
    const blocked = !request ? 'Для покупок войдите через MAX.' :
      skin.owned ? '' :
      skin.number > 1 && saved === null ? 'Сначала купите бойца.' :
      (state?.xp ?? 0) < offer.min_xp ? `Требуется ранг ${offer.min_rank_id}` :
      (state?.coins ?? 0) < offer.price_coins ? 'Недостаточно монет.' : '';
    requirement.textContent = message || blocked || (current ? 'Выбран' : '');
    requirement.hidden = !requirement.textContent;
    button.hidden = !request || Boolean(current);
    button.disabled = Boolean(pending || blocked);
    label.textContent = skin.owned ? 'Выбрать' : 'Купить';
    price.hidden = skin.owned;
    price.lastElementChild!.textContent = offer.price_coins.toLocaleString('ru-RU');
  }

  function show(items: Fighter[], initial: FighterSelection) {
    catalog?.abort();
    catalog = new AbortController();
    const available = items.filter(({ fighter_key }) => configs[`../../../assets/characters/${fighter_key}/config.json`]);
    if (!available.length) throw Error('Каталог бойцов пуст.');
    screen.querySelector('.character-grid')!.replaceChildren();
    content.forEach((element) => { element.hidden = false; });
    const cards = available.map((item) => ({
      item,
      name: item.name,
      level: item.min_rank_id,
      colors: ['#4cdef2', '#758cf3'] as const,
      image: fighterImage({ fighterKey: item.fighter_key, skin: item.selected_skin ?? 1 }, 'card'),
    }));
    const { setImage: setCardImage } = mountCatalog(screen, cards, Math.max(0, available.findIndex(({ fighter_key }) => fighter_key === initial.fighterKey)), ({ item }) => {
      fighter = state?.fighters.find(({ fighter_key }) => fighter_key === item.fighter_key) ?? item;
      skinNumber = fighter.selected_skin ?? 1;
      message = '';
      render();
    }, catalog.signal);
    updateCardImages = (fighters) => {
      const byKey = new Map(fighters.map((item) => [item.fighter_key, item]));
      cards.forEach(({ item }, index) => {
        const updated = byKey.get(item.fighter_key);
        if (updated) setCardImage(index, fighterImage({ fighterKey: updated.fighter_key, skin: updated.selected_skin ?? 1 }, 'card'));
      });
    };
  }

  function apply(next: FightersState) {
    state = next;
    updateCardImages?.(next.fighters);
    if (!content[0].hidden) balance.value = next.coins.toLocaleString('ru-RU');
    updateLobby(next.selected, next.coins);
  }

  button.onclick = () => {
    const send = request;
    if (pending || !send || !fighter || button.disabled || button.hidden) return;
    const target = { fighterKey: fighter.fighter_key, skin: skinNumber };
    const action = fighter.skins.find(({ number }) => number === skinNumber)?.owned ? 'select' : 'purchase';
    button.disabled = true;
    message = '';
    pending = (async () => {
      try {
        const response = await send({ ...target, action });
        if (!response.ok) {
          const { error } = await response.json() as { error: string };
          if (send === request) message = errors[error] ?? 'Не удалось сохранить выбор.';
          return;
        }
        const next = await response.json() as FightersState;
        if (send === request) apply(next);
      } catch {
        if (send !== request) return;
        message = 'Не удалось подтвердить действие.';
        try {
          const response = await send();
          if (response.ok) {
            const next = await response.json() as FightersState;
            if (send === request) apply(next);
          }
        } catch { /* Retry on the next visit. */ }
      }
    })().finally(() => {
      if (send !== request) return;
      pending = undefined;
      render();
    });
  };

  return {
    prepare() {
      balance.value = balance.defaultValue;
      content.forEach((element) => { element.hidden = true; });
      loadError.hidden = true;
    },
    showGuest() {
      request = undefined;
      state = undefined;
      pending = undefined;
      const base = { price_coins: 0, min_rank_id: 1, min_xp: 0 };
      show([{ ...base, fighter_key: 'bear', name: configs['../../../assets/characters/bear/config.json'].name,
        selected_skin: 1, skins: ['Бурый', 'Северный', 'Лесной дух', 'Демон'].map((name, i) => ({
          ...base, name, number: i + 1, owned: i === 0,
        })) }], starterFighter);
    },
    async load(send: RequestFighters, signal: AbortSignal) {
      await pending;
      signal.throwIfAborted();
      const response = await send(undefined, signal);
      if (!response.ok) throw Error();
      const next = await response.json() as FightersState;
      signal.throwIfAborted();
      request = send;
      apply(next);
      show(next.fighters, next.selected);
      balance.value = next.coins.toLocaleString('ru-RU');
    },
    showError() { loadError.hidden = false; },
  };
}
