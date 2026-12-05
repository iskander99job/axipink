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
  canUpgrade?: boolean;
}[] = [
  {
    id: 'bazooka',
    name: weapons.bazooka.label,
    image: levelIcons['../../assets/weapons/bazooka/level1/icon.webp'],
    colors: ['#4cdef2', '#758cf3'],
    description: 'Ракета взрывается при столкновении. Ветер влияет на её траекторию.',
    canUpgrade: true,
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

export function mountArsenal(screen: HTMLElement) {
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
  const storageKey = 'wormix.arsenal.bazooka.level';
  let ownedLevel = 1;
  try {
    const stored = Number(localStorage.getItem(storageKey));
    if (stored === 2 || stored === 3) ownedLevel = stored;
  } catch {
    // The preview still works when storage is unavailable.
  }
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
    const currentLevel = selectedWeapon.canUpgrade ? ownedLevel : 1;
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
    stats.hidden = !current || !selected;
    upgrade.hidden = !selectedWeapon.canUpgrade || level <= currentLevel;
    requirement.hidden = level <= currentLevel + 1;
    requirement.textContent = requirement.hidden ? '' : `Требуется Ур. ${level - 1}`;
    upgradeButton.hidden = level !== currentLevel + 1;
    if (current && selected) {
      for (const { key, label, value } of statRows) {
        label.textContent = selected[key].name;
        renderStat(value, current[key].value, selected[key].value);
      }
    }
  }

  levelButtons.forEach((button, index) => {
    button.addEventListener('click', () => selectLevel(index + 1));
  });
  upgradeButton.addEventListener('click', () => {
    if (!selectedWeapon.canUpgrade || selectedLevel !== ownedLevel + 1) return;
    ownedLevel = selectedLevel;
    try {
      localStorage.setItem(storageKey, String(ownedLevel));
    } catch {
      // Keep the new level for the rest of the session.
    }
    selectLevel(ownedLevel);
    levelButtons[ownedLevel - 1].focus();
  });

  mountCatalog(screen, inventory, 0, (item) => {
    selectedWeapon = item;
    selectLevel(item.canUpgrade ? ownedLevel : 1);
    for (let level = 1; level <= levelButtons.length; level++) {
      if (level === selectedLevel) continue;
      const url = levelIcons[`../../assets/weapons/${item.id}/level${level}/icon.webp`];
      if (url) void preparePreview(url);
    }
    name.textContent = item.name;
    info.textContent = item.description;
  });
}
