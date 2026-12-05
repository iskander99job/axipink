import { weapons } from '../../weapon-config';
import { mountCatalog } from '../shared/catalog';

const inventory = [
  {
    name: weapons.bazooka.label,
    image: new URL('../../assets/weapons/bazooka/level1/icon.png', import.meta.url).href,
    colors: ['#4cdef2', '#758cf3'],
  },
] as const;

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
