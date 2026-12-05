import { weapons } from '../../weapon-config';
import type { WeaponConfig } from '../../weapon-config';
import grenade from '../../assets/weapons/grenade/level1/weapon.config.json';
import teleportGrenade from '../../assets/weapons/teleport_grenade/level1/weapon.config.json';
import { mountCatalog } from '../shared/catalog';

const levelIcons = import.meta.glob<string>('../../assets/weapons/*/level[123]/icon.png', {
  eager: true, query: '?url', import: 'default',
});

const inventory: readonly {
  id: string;
  name: string;
  image: string;
  colors: readonly [string, string];
  description: string;
  weapon?: WeaponConfig;
}[] = [
  {
    id: 'bazooka',
    name: weapons.bazooka.label,
    image: levelIcons['../../assets/weapons/bazooka/level1/icon.png'],
    colors: ['#4cdef2', '#758cf3'],
    description: 'Ракета взрывается при столкновении. Ветер влияет на её траекторию.',
    weapon: weapons.bazooka,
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
  let selectedWeapon = inventory[0];
  const selectLevel = (level: number) => {
    const iconPath = `../../assets/weapons/${selectedWeapon.id}/level${level}/icon.png`;
    preview.src = levelIcons[iconPath] ?? selectedWeapon.image;
    levelButtons.forEach((button, index) => {
      button.setAttribute('aria-pressed', String(index + 1 === level));
    });
  };
  levelButtons.forEach((button, index) => {
    button.addEventListener('click', () => selectLevel(index + 1));
  });

  mountCatalog(screen, inventory, 0, (item) => {
    selectedWeapon = item;
    selectLevel(1);
    name.textContent = item.name;
    info.textContent = item.description;
    stats.hidden = !item.weapon;
    if (item.weapon) {
      damage.textContent = String(item.weapon.explosion.maxDamage);
      speed.textContent = String(item.weapon.maxSpeed);
      radius.textContent = String(item.weapon.explosion.cutRadius);
    }
  });
}
