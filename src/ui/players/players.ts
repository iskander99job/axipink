import bear from '../../assets/characters/bear/config.json';
import { mountCatalog } from '../shared/catalog';

const image = new URL('../../assets/characters/bear/showcase/static.svg', import.meta.url).href;
const fighters = [
  { name: bear.name, colors: ['#4cdef2', '#758cf3'], level: 9, image },
] as const;

export function mountPlayers(screen: HTMLElement) {
  const name = screen.querySelector<HTMLElement>('#players-character-name')!;
  const info = screen.querySelector<HTMLElement>('#players-character-info')!;
  const upgrade = screen.querySelector<HTMLElement>('#upgrade-level')!;

  mountCatalog(screen, fighters, 0, (fighter) => {
    name.textContent = fighter.name;
    info.textContent = `${fighter.name} в вашем списке бойцов.`;
    upgrade.textContent = `До ${fighter.level + 1}-го уровня`;
  });
}
