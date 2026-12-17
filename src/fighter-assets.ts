import { starterFighter, type FighterSelection } from './network/fighters-api';

const images = import.meta.glob<string>('./assets/characters/*/level*/*.svg', {
  eager: true, query: '?url', import: 'default',
});
const showcase = import.meta.glob<string>('./assets/characters/*/level*/showcase/*.svg', {
  eager: true, query: '?url', import: 'default',
});

const animated = import.meta.glob<string>('./generated/characters/*/level*.svg', {
  eager: true, query: '?url', import: 'default',
});

export function fighterImage(fighter: FighterSelection, kind: 'battle' | 'lobby' | 'card' | 'portrait') {
  const { fighterKey, skin } = fighter;
  const path = `./assets/characters/${fighterKey}/level${skin}`;
  if (kind === 'lobby') {
    const image = animated[`./generated/characters/${fighterKey}/level${skin}.svg`];
    if (image) return image;
  } else if (kind !== 'battle') {
    const file = kind === 'card' ? 'static' : 'portrait';
    const image = showcase[`${path}/showcase/${file}.svg`];
    if (image) return image;
  }
  return images[`${path}/${fighterKey}.svg`] ??
    images[`./assets/characters/${starterFighter.fighterKey}/level1/${starterFighter.fighterKey}.svg`];
}
