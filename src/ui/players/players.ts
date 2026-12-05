import { mountCatalog } from '../shared/catalog';

const image = new URL('../../assets/characters/bear/showcase/static.svg', import.meta.url).href;
const fighters = [
  { name: 'Рыцарь', colors: ['#c178ff', '#f094ea'], level: 1 },
  { name: 'Страж', colors: ['#ffe338', '#ffd77d'], level: 4 },
  { name: 'Монстр', colors: ['#c3ef34', '#6cf298'], level: 6 },
  { name: 'Фермер', colors: ['#c3ef34', '#6cf298'], level: 7 },
  { name: 'Лучник', colors: ['#4cdef2', '#758cf3'], level: 9 },
  { name: 'Лучник-ветеран', colors: ['#4cdef2', '#758cf3'], level: 11 },
] as const;

export function mountPlayers(screen: HTMLElement) {
  const name = screen.querySelector<HTMLElement>('#players-character-name')!;
  const info = screen.querySelector<HTMLElement>('#players-character-info')!;
  const upgrade = screen.querySelector<HTMLElement>('#upgrade-level')!;

  mountCatalog(screen, fighters.map((fighter) => ({ ...fighter, image })), 4, (fighter) => {
    name.textContent = fighter.name;
    info.textContent = `${fighter.name} в вашем списке бойцов. Выберите карточку или воспользуйтесь стрелками.`;
    upgrade.textContent = `До ${fighter.level + 1}-го уровня`;
  });
}
