import { weapons } from '../../weapon-config';
import { mountCatalog } from '../shared/catalog';

const inventory = [
  {
    weapon: weapons.bazooka,
    image: new URL('../../assets/ui/Arsenal_Bazooka.svg', import.meta.url).href,
    description: 'Ракета взрывается при столкновении. Ветер влияет на её траекторию.',
    colors: ['#4cdef2', '#758cf3'],
  },
  {
    weapon: weapons.grenade,
    image: new URL('../../assets/weapons/grenade.svg', import.meta.url).href,
    description: 'Граната отскакивает от грунта и взрывается по таймеру.',
    colors: ['#c3ef34', '#6cf298'],
  },
] as const;

export function mountArsenal(screen: HTMLElement) {
  const preview = screen.querySelector<HTMLImageElement>('#weapon-preview')!;
  const name = screen.querySelector<HTMLElement>('#arsenal-character-name')!;
  const info = screen.querySelector<HTMLElement>('#arsenal-character-info')!;
  const damage = screen.querySelector<HTMLElement>('#weapon-damage')!;
  const speed = screen.querySelector<HTMLElement>('#weapon-speed')!;
  const radius = screen.querySelector<HTMLElement>('#weapon-radius')!;

  mountCatalog(screen, inventory.map((item) => ({ ...item, name: item.weapon.label })), 0, (item) => {
    preview.src = item.image;
    name.textContent = item.name;
    info.textContent = item.description;
    damage.textContent = String(item.weapon.explosion.maxDamage);
    speed.textContent = String(item.weapon.maxSpeed);
    radius.textContent = String(item.weapon.explosion.cutRadius);
  });
}
