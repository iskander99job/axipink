import { weapons } from '../../weapon-config';
import { mountCatalog } from '../shared/catalog';

const levels = import.meta.glob<{ displayName: string; level: number }>(
  '../../assets/weapons/bazooka/level*/weapon.config.json', { eager: true, import: 'default' },
);
const icons = import.meta.glob<string>('../../assets/weapons/bazooka/level*/icon.png', {
  eager: true, query: '?url', import: 'default',
});
const inventory = Object.values(levels).sort((a, b) => a.level - b.level).map(({ displayName, level }) => ({
  name: `${displayName} · ур. ${level}`,
  image: icons[`../../assets/weapons/bazooka/level${level}/icon.png`],
  colors: ['#4cdef2', '#758cf3'] as const,
}));

export function mountArsenal(screen: HTMLElement) {
  const preview = screen.querySelector<HTMLImageElement>('#weapon-preview')!;
  const name = screen.querySelector<HTMLElement>('#arsenal-character-name')!;
  const info = screen.querySelector<HTMLElement>('#arsenal-character-info')!;
  const damage = screen.querySelector<HTMLElement>('#weapon-damage')!;
  const speed = screen.querySelector<HTMLElement>('#weapon-speed')!;
  const radius = screen.querySelector<HTMLElement>('#weapon-radius')!;

  mountCatalog(screen, inventory, 0, (item) => {
    preview.src = item.image;
    name.textContent = item.name;
    info.textContent = 'Ракета взрывается при столкновении. Ветер влияет на её траекторию.';
    damage.textContent = String(weapons.bazooka.explosion.maxDamage);
    speed.textContent = String(weapons.bazooka.maxSpeed);
    radius.textContent = String(weapons.bazooka.explosion.cutRadius);
  });
}
