import { weapons } from '../../weapon-config';
import grenade from '../../assets/weapons/grenade/level1/weapon.config.json';
import teleportGrenade from '../../assets/weapons/teleport_grenade/level1/weapon.config.json';
import { mountCatalog } from '../shared/catalog';

const levelIcons = import.meta.glob<string>('../../assets/weapons/*/level[123]/icon.png', {
  eager: true, query: '?url', import: 'default',
});

const levelConfigs = import.meta.glob<{ arsenalUi?: { y: number } }>(
  '../../assets/weapons/*/level[123]/weapon.config.json', { eager: true, import: 'default' },
);

const bazookaLevels = [
  { damage: weapons.bazooka.explosion.maxDamage, speed: weapons.bazooka.maxSpeed, radius: weapons.bazooka.explosion.cutRadius },
  { damage: 60, speed: weapons.bazooka.maxSpeed, radius: 50 },
  { damage: 70, speed: weapons.bazooka.maxSpeed, radius: 54 },
];

const inventory: readonly {
  id: string;
  name: string;
  image: string;
  colors: readonly [string, string];
  description: string;
  levels?: readonly (typeof bazookaLevels)[number][];
}[] = [
  {
    id: 'bazooka',
    name: weapons.bazooka.label,
    image: levelIcons['../../assets/weapons/bazooka/level1/icon.png'],
    colors: ['#4cdef2', '#758cf3'],
    description: 'Ракета взрывается при столкновении. Ветер влияет на её траекторию.',
    levels: bazookaLevels,
  },
  {
    id: 'grenade',
    name: grenade.displayName,
    image: levelIcons['../../assets/weapons/grenade/level1/icon.png'],
    colors: ['#c3ef34', '#6cf298'],
    description: 'Граната пока доступна только в арсенале.',
  },
  {
    id: 'teleport_grenade',
    name: teleportGrenade.displayName,
    image: levelIcons['../../assets/weapons/teleport_grenade/level1/icon.png'],
    colors: ['#b2a1ff', '#7968df'],
    description: 'Телепортационная граната пока доступна только в арсенале.',
  },
];

export function mountArsenal(screen: HTMLElement) {
  const preview = screen.querySelector<HTMLImageElement>('#weapon-preview')!;
  const name = screen.querySelector<HTMLElement>('#arsenal-character-name')!;
  const info = screen.querySelector<HTMLElement>('#arsenal-character-info')!;
  const stats = screen.querySelector<HTMLElement>('.character-stats')!;
  const damage = screen.querySelector<HTMLElement>('#weapon-damage')!;
  const speed = screen.querySelector<HTMLElement>('#weapon-speed')!;
  const radius = screen.querySelector<HTMLElement>('#weapon-radius')!;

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

  function selectLevel(level: number) {
    selectedLevel = level;
    const levelPath = `../../assets/weapons/${selectedWeapon.id}/level${level}`;
    preview.src = levelIcons[`${levelPath}/icon.png`] ?? selectedWeapon.image;
    const offsetY = levelConfigs[`${levelPath}/weapon.config.json`]?.arsenalUi?.y ?? 0;
    preview.style.setProperty('--arsenal-preview-y', String(offsetY));
    const levels = selectedWeapon.levels;
    const currentLevel = levels ? ownedLevel : 1;
    levelButtons.forEach((button, index) => {
      button.setAttribute('aria-pressed', String(index + 1 === level));
      if (index + 1 === currentLevel) {
        button.setAttribute('aria-current', 'step');
        button.append(currentLabel);
      } else {
        button.removeAttribute('aria-current');
      }
    });
    stats.hidden = !levels;
    upgrade.hidden = !levels || level <= currentLevel;
    requirement.hidden = level <= currentLevel + 1;
    requirement.textContent = requirement.hidden ? '' : `Требуется Ур. ${level - 1}`;
    upgradeButton.hidden = level !== currentLevel + 1;
    if (levels) {
      const current = levels[currentLevel - 1];
      const selected = levels[level - 1];
      renderStat(damage, current.damage, selected.damage);
      renderStat(speed, current.speed, selected.speed);
      renderStat(radius, current.radius, selected.radius);
    }
  }

  levelButtons.forEach((button, index) => {
    button.addEventListener('click', () => selectLevel(index + 1));
  });
  upgradeButton.addEventListener('click', () => {
    if (!selectedWeapon.levels || selectedLevel !== ownedLevel + 1) return;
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
    selectLevel(item.levels ? ownedLevel : 1);
    name.textContent = item.name;
    info.textContent = item.description;
  });
}
