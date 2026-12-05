import { weapons } from '../../weapon-config';
import type { WeaponConfig } from '../../weapon-config';
import grenade from '../../assets/weapons/grenade/level1/weapon.config.json';
import teleportGrenade from '../../assets/weapons/teleport_grenade/level1/weapon.config.json';
import { mountCatalog } from '../shared/catalog';

const inventory: readonly {
  name: string;
  image: string;
  colors: readonly [string, string];
  description: string;
  weapon?: WeaponConfig;
}[] = [
  {
    name: weapons.bazooka.label,
    image: new URL('../../assets/weapons/bazooka/level1/icon.png', import.meta.url).href,
    colors: ['#4cdef2', '#758cf3'],
    description: 'Ракета взрывается при столкновении. Ветер влияет на её траекторию.',
    weapon: weapons.bazooka,
  },
  {
    name: grenade.displayName,
    image: new URL('../../assets/weapons/grenade/level1/icon.png', import.meta.url).href,
    colors: ['#c3ef34', '#6cf298'],
    description: 'Граната пока доступна только в арсенале.',
  },
  {
    name: teleportGrenade.displayName,
    image: new URL('../../assets/weapons/teleport_grenade/level1/icon.png', import.meta.url).href,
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
  const selectLevel = (selected: HTMLButtonElement) => {
    for (const button of levelButtons) {
      button.setAttribute('aria-pressed', String(button === selected));
    }
  };
  for (const button of levelButtons) {
    button.addEventListener('click', () => selectLevel(button));
  }

  mountCatalog(screen, inventory, 0, (item) => {
    selectLevel(levelButtons[0]);
    preview.src = item.image;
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
