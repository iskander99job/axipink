import type { ArsenalState, WeaponLevel } from '../../network/arsenal-api';
import { weapons } from '../../weapon-config';
import grenade from '../../assets/weapons/grenade/level1/weapon.config.json';
import teleportGrenade from '../../assets/weapons/teleport_grenade/level1/weapon.config.json';
import { mountCatalog } from '../shared/catalog';

const levelIcons = import.meta.glob<string>('../../assets/weapons/*/level[123]/icon.webp', {
  eager: true, query: '?url', import: 'default',
});

const statKeys = ['damage', 'speed', 'radius'] as const;
type WeaponProps = Record<(typeof statKeys)[number], { name: string; value: number }>;

const levelConfigs = import.meta.glob<{ arsenalUi?: { y: number }; props?: WeaponProps }>(
  '../../assets/weapons/*/level[123]/weapon.config.json', { eager: true, import: 'default' },
);

const inventory: readonly {
  id: string;
  name: string;
  image: string;
  colors: readonly [string, string];
  description: string;
}[] = [
  {
    id: 'bazooka',
    name: weapons.bazooka.label,
    image: levelIcons['../../assets/weapons/bazooka/level1/icon.webp'],
    colors: ['#4cdef2', '#758cf3'],
    description: 'Ракета взрывается при столкновении. Ветер влияет на её траекторию.',
  },
  {
    id: 'grenade',
    name: grenade.displayName,
    image: levelIcons['../../assets/weapons/grenade/level1/icon.webp'],
    colors: ['#c3ef34', '#6cf298'],
    description: 'Граната пока доступна только в арсенале.',
  },
  {
    id: 'teleport_grenade',
    name: teleportGrenade.displayName,
    image: levelIcons['../../assets/weapons/teleport_grenade/level1/icon.webp'],
    colors: ['#b2a1ff', '#7968df'],
    description: 'Телепортационная граната пока доступна только в арсенале.',
  },
];

export type RequestArsenal = (purchase?: WeaponLevel) => Promise<Response>;

const purchaseErrors: Record<string, string> = {
  invalid_level: 'Уровень уже куплен или требуется предыдущий.',
  unknown_weapon_level: 'Этот уровень недоступен.',
};

export function mountArsenal(screen: HTMLElement, showBalance: (coins: number) => void) {
  let preview = screen.querySelector<HTMLImageElement>('#weapon-preview')!;
  const previews = new Map<string, Promise<HTMLImageElement | undefined>>();
  let previewRequest = 0;
  const name = screen.querySelector<HTMLElement>('#arsenal-character-name')!;
  const info = screen.querySelector<HTMLElement>('#arsenal-character-info')!;
  const stats = screen.querySelector<HTMLElement>('.character-stats')!;
  const statRows = statKeys.map((key) => {
    const value = screen.querySelector<HTMLElement>(`#weapon-${key}`)!;
    const label = value.parentElement!.querySelector<HTMLElement>('dt span')!;
    return { key, label, value };
  });

  const levelButtons = screen.querySelectorAll<HTMLButtonElement>('.arsenal-level-options button');
  const upgrade = screen.querySelector<HTMLElement>('#arsenal-upgrade')!;
  const requirement = screen.querySelector<HTMLElement>('#arsenal-upgrade-requirement')!;
  const upgradeButton = screen.querySelector<HTMLButtonElement>('#arsenal-upgrade-button')!;
  const currentLabel = document.createElement('small');
  currentLabel.textContent = 'Текущий';
  const balance = screen.querySelector<HTMLOutputElement>('#arsenal-coin-balance')!;
  const action = screen.querySelector<HTMLElement>('#arsenal-purchase-action')!;
  const price = screen.querySelector<HTMLElement>('#arsenal-purchase-price')!;
  let requestArsenal: RequestArsenal | undefined;
  let arsenal: ArsenalState | undefined;
  let busy = false;
  let message = '';
  let selectedWeapon = inventory[0];
  let selectedLevel = 1;

  function renderStat(element: HTMLElement, current: number, selected: number) {
    element.textContent = String(current);
    if (current === selected) return;
    const delta = document.createElement('span');
    delta.className = 'arsenal-stat-delta';
    delta.textContent = selected > current ? `+${selected - current}` : `−${current - selected}`;
    element.append(` → ${selected}`, delta);
  }

  function preparePreview(url: string) {
    const cached = previews.get(url);
    if (cached) return cached;

    const image = new Image();
    image.id = preview.id;
    image.className = preview.className;
    image.alt = preview.alt;
    image.draggable = preview.draggable;
    image.src = url;
    const pending = image.decode().then(() => image).catch(() => {
      previews.delete(url);
      return undefined;
    });
    previews.set(url, pending);
    return pending;
  }

  function ownedLevel() {
    return arsenal?.player_weapons.find(({ weapon_key }) => weapon_key === selectedWeapon.id)?.level ?? 0;
  }

  function selectLevel(level: number) {
    selectedLevel = level;
    const levelPath = `../../assets/weapons/${selectedWeapon.id}/level${level}`;
    const previewUrl = levelIcons[`${levelPath}/icon.webp`] ?? selectedWeapon.image;
    const offsetY = levelConfigs[`${levelPath}/weapon.config.json`]?.arsenalUi?.y ?? 0;
    const request = ++previewRequest;
    void preparePreview(previewUrl).then((image) => {
      if (!image || request !== previewRequest) return;
      image.style.setProperty('--arsenal-preview-y', String(offsetY));
      if (preview === image) return;
      preview.replaceWith(image);
      preview = image;
    });
    const currentLevel = ownedLevel();
    currentLabel.remove();
    levelButtons.forEach((button, index) => {
      button.setAttribute('aria-pressed', String(index + 1 === level));
      if (index + 1 === currentLevel) {
        button.setAttribute('aria-current', 'step');
        button.append(currentLabel);
      } else {
        button.removeAttribute('aria-current');
      }
    });
    const current = levelConfigs[`../../assets/weapons/${selectedWeapon.id}/level${currentLevel}/weapon.config.json`]?.props;
    const selected = levelConfigs[`${levelPath}/weapon.config.json`]?.props;
    stats.hidden = !selected;
    const offer = arsenal?.weapons.find(({ weapon_key, level: target }) =>
      weapon_key === selectedWeapon.id && target === level);
    const next = !!offer && level === currentLevel + 1;
    const cost = offer?.price_coins.toLocaleString('ru-RU');
    const prerequisite = offer && level > currentLevel + 1 ? `Требуется Ур. ${level - 1} · ${cost} монет` : '';
    const cannotAfford = next && offer.price_coins > (arsenal?.coins ?? 0);
    requirement.textContent = message || prerequisite;
    requirement.hidden = !requirement.textContent;
    upgrade.hidden = !next && requirement.hidden;
    upgradeButton.hidden = !next;
    upgradeButton.disabled = busy || !next || cannotAfford;
    upgradeButton.classList.toggle('upgrade-button-yellow', currentLevel > 0);
    action.textContent = currentLevel ? 'Улучшить' : 'Купить';
    price.textContent = cost ?? '';
    upgradeButton.setAttribute('aria-label', `${action.textContent} за ${cost ?? ''} монет`);
    if (selected) {
      for (const { key, label, value } of statRows) {
        label.textContent = selected[key].name;
        renderStat(value, current?.[key].value ?? selected[key].value, selected[key].value);
      }
    }
  }

  function updateArsenal(state: ArsenalState) {
    arsenal = state;
    balance.value = state.coins.toLocaleString('ru-RU');
    showBalance(state.coins);
  }

  async function refresh(request: RequestArsenal | undefined) {
    if (request === requestArsenal && busy) return;
    if (request !== requestArsenal) {
      requestArsenal = request;
      arsenal = undefined;
      balance.value = '—';
    }
    busy = !!request;
    message = request ? 'Загрузка арсенала…' : 'Для покупок войдите через MAX.';
    selectLevel(selectedLevel);
    if (!request) return;
    try {
      const response = await request();
      if (!response.ok) throw Error();
      const state = await response.json() as ArsenalState;
      if (request !== requestArsenal) return;
      updateArsenal(state);
      message = '';
    } catch {
      if (request === requestArsenal) {
        arsenal = undefined;
        balance.value = '—';
        message = 'Не удалось загрузить арсенал.';
      }
    } finally {
      if (request === requestArsenal) {
        busy = false;
        selectLevel(selectedLevel);
      }
    }
  }

  levelButtons.forEach((button, index) => {
    button.addEventListener('click', () => selectLevel(index + 1));
  });
  upgradeButton.addEventListener('click', async () => {
    const request = requestArsenal;
    if (!request || busy || upgradeButton.disabled || upgradeButton.hidden) return;
    const purchase = { weapon_key: selectedWeapon.id, level: selectedLevel };
    busy = true;
    message = '';
    selectLevel(selectedLevel);
    let failure = 'Не удалось подтвердить покупку.';
    try {
      const response = await request(purchase);
      if (!response.ok) {
        const { error } = await response.json() as { error: string };
        failure = error === 'insufficient_coins' ? '' : (purchaseErrors[error] ?? 'Не удалось купить уровень.');
        throw Error();
      }
      const state = await response.json() as ArsenalState;
      if (request !== requestArsenal) return;
      updateArsenal(state);
      if (selectedWeapon.id === purchase.weapon_key && selectedLevel === purchase.level && !screen.hidden) {
        levelButtons[purchase.level - 1].focus();
      }
    } catch {
      if (request !== requestArsenal) return;
      // A retry can follow a committed purchase whose response never arrived.
      busy = false;
      await refresh(request);
      if (request === requestArsenal && failure) message = failure;
    } finally {
      if (request === requestArsenal) {
        busy = false;
        selectLevel(selectedLevel);
      }
    }
  });

  mountCatalog(screen, inventory, 0, (item) => {
    selectedWeapon = item;
    selectLevel(ownedLevel() || 1);
    for (let level = 1; level <= levelButtons.length; level++) {
      if (level === selectedLevel) continue;
      const url = levelIcons[`../../assets/weapons/${item.id}/level${level}/icon.webp`];
      if (url) void preparePreview(url);
    }
    name.textContent = item.name;
    info.textContent = item.description;
  });
  return refresh;
}
