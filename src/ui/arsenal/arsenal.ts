import { readArsenal, type ArsenalPurchase, type ArsenalState, type RequestArsenal } from '../../network/arsenal-api';
import { levelIcons, weaponNames } from '../../weapon-assets';
import type { WeaponStat } from '../../weapon-config';
import { mountCatalog } from '../shared/catalog';

type WeaponProps = Record<string, WeaponStat>;

const levelConfigs = import.meta.glob<{ arsenalUi?: { y: number }; props?: WeaponProps }>(
  '../../assets/weapons/*/level[123]/weapon.config.json', { eager: true, import: 'default' },
);

const inventory: readonly {
  id: string;
  name: string;
  image: string;
  imageScale?: number;
  colors: readonly [string, string];
  description: string;
}[] = [
  {
    id: 'bazooka',
    name: weaponNames.bazooka,
    image: levelIcons['./assets/weapons/bazooka/level1/icon.webp'],
    colors: ['#4cdef2', '#758cf3'],
    description: 'Ракета взрывается при столкновении. Ветер влияет на её траекторию.',
  },
  {
    id: 'grenade',
    name: weaponNames.grenade,
    image: levelIcons['./assets/weapons/grenade/level1/icon.webp'],
    colors: ['#c3ef34', '#6cf298'],
    description: 'Отскакивает от поверхностей и взрывается через 3 секунды после первого контакта с рельефом. Ветер не влияет на её полёт.',
  },
  {
    id: 'teleport_grenade',
    name: weaponNames.teleport_grenade,
    image: levelIcons['./assets/weapons/teleport_grenade/level1/icon.webp'],
    colors: ['#b2a1ff', '#7968df'],
    description: 'Телепортационная граната пока доступна только в арсенале.',
  },
  {
    id: 'shotgun',
    imageScale: 1.16,
    name: weaponNames.shotgun,
    image: levelIcons['./assets/weapons/shotgun/level1/icon.webp'],
    colors: ['#9bec58', '#4ab76e'],
    description: 'Дробовик с тремя уровнями улучшения.',
  },
  {
    id: 'uzi',
    name: weaponNames.uzi,
    image: levelIcons['./assets/weapons/uzi/level1/icon.webp'],
    colors: ['#72d9f3', '#5682da'],
    description: 'Компактный Uzi с тремя уровнями улучшения.',
  },
];

const purchaseErrors: Record<string, string> = {
  invalid_level: 'Уровень уже куплен или требуется предыдущий.',
  unknown_weapon_level: 'Этот уровень недоступен.',
  rank_required: 'Требуется более высокий ранг.',
  invalid_stock: 'Запас изменился или достиг максимума.',
};

export function mountArsenal(screen: HTMLElement, showBalance: (coins: number) => void) {
  let preview = screen.querySelector<HTMLImageElement>('#weapon-preview')!;
  const previews = new Map<string, { image: HTMLImageElement; ready: Promise<boolean> }>();
  let previewRequest = 0;
  const name = screen.querySelector<HTMLElement>('#arsenal-character-name')!;
  const info = screen.querySelector<HTMLElement>('#arsenal-character-info')!;
  const stats = screen.querySelector<HTMLElement>('.character-stats')!;
  const statList = stats.querySelector('dl')!;
  const statTemplates = new Map(Array.from(statList.querySelectorAll<HTMLElement>('[data-stat]'),
    row => [row.dataset.stat!, row] as const));
  const defaultStat = statTemplates.get('damage')!;
  statTemplates.set('maxDamage', defaultStat);
  statTemplates.set('damageRadius', statTemplates.get('radius')!);

  const levels = screen.querySelector<HTMLElement>('.arsenal-levels')!;
  const levelButtons = levels.querySelectorAll<HTMLButtonElement>('.arsenal-level-options button');
  const upgrade = screen.querySelector<HTMLElement>('#arsenal-upgrade')!;
  const stockPanel = screen.querySelector<HTMLElement>('#arsenal-stock')!;
  const stockCount = screen.querySelector<HTMLOutputElement>('#arsenal-stock-count')!;
  const stockButton = screen.querySelector<HTMLButtonElement>('#arsenal-stock-button')!;
  const stockPrice = screen.querySelector<HTMLElement>('#arsenal-stock-price')!;
  const requirement = screen.querySelector<HTMLElement>('#arsenal-upgrade-requirement')!;
  const upgradeButton = screen.querySelector<HTMLButtonElement>('#arsenal-upgrade-button')!;
  const currentLabel = document.createElement('small');
  currentLabel.textContent = 'Текущий';
  const balance = screen.querySelector<HTMLOutputElement>('#arsenal-coin-balance')!;
  const action = screen.querySelector<HTMLElement>('#arsenal-purchase-action')!;
  const price = screen.querySelector<HTMLElement>('#arsenal-purchase-price')!;
  let requestArsenal: RequestArsenal | undefined;
  let arsenal: ArsenalState | undefined;
  let balanceAvailable = false;
  const content = screen.querySelectorAll<HTMLElement>('[data-arsenal-content]');
  const loadError = screen.querySelector<HTMLElement>('#arsenal-load-error')!;
  let purchasePending: Promise<void> | undefined;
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
    const ready = image.decode().then(() => true).catch(() => {
      previews.delete(url);
      return false;
    });
    const asset = { image, ready };
    previews.set(url, asset);
    return asset;
  }

  function ownedWeapon() {
    return arsenal?.player_weapons.find(({ weapon_key }) => weapon_key === selectedWeapon.id);
  }

  function ownedLevel() {
    const level = ownedWeapon()?.level ?? 0;
    return levelConfigs[`../../assets/weapons/${selectedWeapon.id}/level${level}/weapon.config.json`] ? level : 0;
  }

  function selectLevel(level: number, immediate = false) {
    const currentLevel = ownedLevel();
    if (level < currentLevel) return;
    const levelPath = `../../assets/weapons/${selectedWeapon.id}/level${level}`;
    const config = levelConfigs[`${levelPath}/weapon.config.json`];
    if (!config) return;
    selectedLevel = level;
    const previewUrl = levelIcons[`./assets/weapons/${selectedWeapon.id}/level${level}/icon.webp`] ?? selectedWeapon.image;
    const offsetY = config.arsenalUi?.y ?? 0;
    const request = ++previewRequest;
    const { image, ready } = preparePreview(previewUrl);
    const showPreview = () => {
      if (request !== previewRequest) return;
      image.style.setProperty('--arsenal-preview-y', String(offsetY));
      image.style.setProperty('--arsenal-preview-scale', String(selectedWeapon.imageScale ?? 1));
      if (preview === image) return;
      preview.replaceWith(image);
      preview = image;
    };
    if (immediate) showPreview();
    else void ready.then((decoded) => { if (decoded) showPreview(); });
    currentLabel.remove();
    let availableLevels = 0;
    levelButtons.forEach((button, index) => {
      button.hidden = !levelConfigs[`../../assets/weapons/${selectedWeapon.id}/level${index + 1}/weapon.config.json`];
      if (!button.hidden) availableLevels++;
      button.disabled = index + 1 < currentLevel;
      button.setAttribute('aria-pressed', String(index + 1 === level));
      if (index + 1 === currentLevel) {
        button.setAttribute('aria-current', 'step');
        button.append(currentLabel);
      } else {
        button.removeAttribute('aria-current');
      }
    });
    levels.hidden = availableLevels <= 1;
    const comparisonLevel = currentLevel || 1;
    const current = levelConfigs[`../../assets/weapons/${selectedWeapon.id}/level${comparisonLevel}/weapon.config.json`]?.props;
    const selected = Object.entries(config.props ?? {}).filter(([, stat]) => !stat.hiddenInShop);
    stats.hidden = selected.length === 0;
    const offer = arsenal?.weapons.find(({ weapon_key, level: target }) =>
      weapon_key === selectedWeapon.id && target === level);
    const hasUpgradeOffer = !!offer && level > currentLevel;
    const next = hasUpgradeOffer && level === currentLevel + 1;
    const cost = offer?.price_coins.toLocaleString('ru-RU');
    const cannotAfford = next && offer.price_coins > (arsenal?.coins ?? 0);
    const rankLocked = !!offer && level > currentLevel && (arsenal?.xp ?? 0) < (offer.min_xp ?? 0);
    const rankRequirement = rankLocked ? `Требуется ранг ${offer.min_rank_id}` : '';
    requirement.textContent = message || rankRequirement;
    requirement.hidden = !requirement.textContent;
    const stock = level === currentLevel
      ? arsenal?.weapon_stock?.find(({ weapon_key }) => weapon_key === selectedWeapon.id)
      : undefined;
    stockPanel.hidden = !stock;
    if (stock) {
      const total = stock.base_uses + (ownedWeapon()?.extra_uses ?? 0);
      stockCount.value = String(total);
      stockButton.hidden = total >= stock.max_uses;
      stockButton.disabled = busy || !balanceAvailable || stock.extra_use_price_coins > (arsenal?.coins ?? 0);
      stockPrice.textContent = stock.extra_use_price_coins.toLocaleString('ru-RU');
      stockButton.setAttribute('aria-label', `Добавить одно применение за ${stockPrice.textContent} монет`);
    }
    upgrade.hidden = !hasUpgradeOffer && !stock && requirement.hidden;
    upgradeButton.hidden = !hasUpgradeOffer;
    upgradeButton.disabled = busy || !next || !balanceAvailable || cannotAfford || rankLocked;
    upgradeButton.classList.toggle('upgrade-button-yellow', level > 1);
    action.textContent = level > 1 ? 'Улучшить' : 'Купить';
    price.textContent = cost ?? '';
    upgradeButton.setAttribute('aria-label', `${action.textContent} за ${cost ?? ''} монет`);
    statList.replaceChildren(...selected.map(([key, stat]) => {
      const row = (statTemplates.get(key) ?? defaultStat).cloneNode(true) as HTMLElement;
      row.querySelector('dt span')!.textContent = stat.name;
      renderStat(row.querySelector('dd')!, current?.[key]?.value ?? stat.value, stat.value);
      return row;
    }));
  }

  function updateArsenal(state: ArsenalState) {
    arsenal = state;
    inventory.forEach(({ id }, index) => {
      const base = state.weapons.find(({ weapon_key, level }) => weapon_key === id && level === 1);
      catalog.setRank(index, base?.min_rank_id);
    });
    balanceAvailable = true;
    if (!content[0].hidden) balance.value = state.coins.toLocaleString('ru-RU');
    showBalance(state.coins);
  }

  function prepare() {
    content.forEach((element) => { element.hidden = true; });
    balance.value = '—';
    loadError.hidden = true;
  }

  function showContent() {
    selectLevel(Math.max(selectedLevel, ownedLevel()), true);
    balance.value = arsenal?.coins.toLocaleString('ru-RU') ?? '—';
    content.forEach((element) => { element.hidden = false; });
  }

  function showGuest() {
    requestArsenal = undefined;
    arsenal = undefined;
    inventory.forEach((_, index) => catalog.setRank(index));
    balanceAvailable = false;
    message = 'Для покупок войдите через MAX.';
    showContent();
  }

  async function load(request: RequestArsenal, signal: AbortSignal) {
    await purchasePending;
    signal.throwIfAborted();
    const state = await readArsenal(request, signal);
    signal.throwIfAborted();
    requestArsenal = request;
    message = '';
    updateArsenal(state);
    showContent();
  }

  levelButtons.forEach((button, index) => {
    button.addEventListener('click', () => selectLevel(index + 1));
  });
  async function purchase(target: ArsenalPurchase) {
    const request = requestArsenal;
    if (!request || busy) return;
    busy = true;
    message = '';
    selectLevel(selectedLevel);
    let failure = 'Не удалось подтвердить покупку.';
    try {
      const response = await request(target);
      if (!response.ok) {
        const { error } = await response.json() as { error: string };
        failure = error === 'insufficient_coins' ? '' : (purchaseErrors[error] ?? 'Не удалось выполнить покупку.');
        throw Error();
      }
      const state = await response.json() as ArsenalState;
      if (request !== requestArsenal) return;
      updateArsenal(state);
      if (target.extra_uses === undefined && selectedWeapon.id === target.weapon_key &&
          selectedLevel === target.level && !screen.hidden && !levels.hidden) {
        levelButtons[target.level - 1].focus();
      }
    } catch {
      if (request !== requestArsenal) return;
      // A retry can follow a committed purchase whose response never arrived.
      try {
        const state = await readArsenal(request);
        if (request === requestArsenal) updateArsenal(state);
      } catch {
        if (request === requestArsenal) {
          balanceAvailable = false;
          balance.value = '—';
          if (!failure) failure = 'Не удалось обновить баланс.';
        }
      }
      if (request === requestArsenal) message = failure;
    } finally {
      if (request === requestArsenal) {
        busy = false;
        selectLevel(Math.max(selectedLevel, ownedLevel()));
      }
    }
  }

  function startPurchase(target: ArsenalPurchase) {
    if (purchasePending) return;
    purchasePending = purchase(target).finally(() => { purchasePending = undefined; });
  }

  upgradeButton.addEventListener('click', () => {
    if (upgradeButton.disabled || upgradeButton.hidden) return;
    startPurchase({ weapon_key: selectedWeapon.id, level: selectedLevel });
  });
  stockButton.addEventListener('click', () => {
    if (stockPanel.hidden || stockButton.disabled || stockButton.hidden) return;
    startPurchase({
      weapon_key: selectedWeapon.id,
      level: selectedLevel,
      extra_uses: (ownedWeapon()?.extra_uses ?? 0) + 1,
    });
  });

  const catalog = mountCatalog(screen, inventory, 0, (item) => {
    selectedWeapon = item;
    selectLevel(ownedLevel() || 1);
    for (let level = 1; level <= levelButtons.length; level++) {
      if (level === selectedLevel) continue;
      const url = levelIcons[`./assets/weapons/${item.id}/level${level}/icon.webp`];
      if (url) preparePreview(url);
    }
    name.textContent = item.name;
    info.textContent = item.description;
  });
  return { prepare, load, showGuest, showError: () => { loadError.hidden = false; } };
}
