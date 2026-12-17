import './catalog.css';

interface Card {
  name: string;
  image: string;
  colors: readonly [string, string];
  level?: number;
}

export function mountCatalog<T extends Card>(
  screen: HTMLElement, items: readonly T[], initial: number, renderDetails: (item: T) => void, signal?: AbortSignal,
) {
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
    return { button, image };
  });

  function select(index: number, reveal = false) {
    cards[selected].button.setAttribute('aria-pressed', 'false');
    selected = index;
    cards[selected].button.setAttribute('aria-pressed', 'true');
    previous.hidden = selected === 0;
    next.hidden = selected === items.length - 1;
    renderDetails(items[selected]);
    if (reveal) cards[selected].button.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  previous.addEventListener('click', () => select(selected - 1, true), { signal });
  next.addEventListener('click', () => select(selected + 1, true), { signal });
  select(initial, true);
  return (index: number, url: string) => {
    const { image } = cards[index];
    if (image.getAttribute('src') !== url) image.src = url;
  };
}
