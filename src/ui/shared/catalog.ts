import './catalog.css';

const images = import.meta.glob<string>([
  '../../assets/ui/Icon_WhiteIcon_Arrow_Back.png',
  '../../assets/ui/IconGroup_StatsIcon_{Critical,Attack,Defense,Life,Speed}.png',
], { eager: true, query: '?url', import: 'default' });

interface Card {
  name: string;
  image: string;
  colors: readonly [string, string];
  level?: number;
}

export function mountCatalog<T extends Card>(
  screen: HTMLElement, items: readonly T[], initial: number, renderDetails: (item: T) => void,
) {
  for (const image of screen.querySelectorAll<HTMLImageElement>('[data-catalog-image]')) {
    image.src = images[`../../assets/ui/${image.dataset.catalogImage}`];
  }
  const grid = screen.querySelector<HTMLElement>('.character-grid')!;
  const previous = screen.querySelector<HTMLButtonElement>('.character-arrow.previous')!;
  const next = screen.querySelector<HTMLButtonElement>('.character-arrow.next')!;
  let selected = initial;

  const cards = items.map((item, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = item.level === undefined ? 'character-card weapon-card' : 'character-card';
    button.style.setProperty('--card-top', item.colors[0]);
    button.style.setProperty('--card-bottom', item.colors[1]);
    button.setAttribute('aria-label', item.name);
    button.setAttribute('aria-pressed', 'false');

    const image = new Image();
    image.src = item.image;
    image.alt = '';
    image.draggable = false;
    button.append(image);
    if (item.level !== undefined) {
      const level = document.createElement('span');
      level.textContent = String(item.level);
      button.append(level);
    }
    button.addEventListener('click', () => select(index));
    grid.append(button);
    return button;
  });

  function select(index: number, reveal = false) {
    cards[selected].setAttribute('aria-pressed', 'false');
    selected = index;
    cards[selected].setAttribute('aria-pressed', 'true');
    previous.hidden = selected === 0;
    next.hidden = selected === items.length - 1;
    renderDetails(items[selected]);
    if (reveal) cards[selected].scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  previous.addEventListener('click', () => select(selected - 1, true));
  next.addEventListener('click', () => select(selected + 1, true));
  select(initial, true);
}
