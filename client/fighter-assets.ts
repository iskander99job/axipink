import { starterFighter } from './network/fighters-api';
import type { FighterSelection } from '../shared/api/fighters';

const images = import.meta.glob<string>('../assets/characters/*/level*/*.svg', {
  eager: true, query: '?url', import: 'default',
});
const showcase = import.meta.glob<string>('../assets/characters/*/level*/showcase/static.svg', {
  eager: true, query: '?url', import: 'default',
});

const animated = import.meta.glob<string>('../generated/client/characters/*/level*.svg', {
  eager: true, query: '?url', import: 'default',
});

export function fighterImage(fighter: FighterSelection, kind: 'battle' | 'lobby' | 'card') {
  const { fighterKey, skin } = fighter;
  const path = `../assets/characters/${fighterKey}/level${skin}`;
  if (kind === 'lobby') {
    const image = animated[`../generated/client/characters/${fighterKey}/level${skin}.svg`];
    if (image) return image;
  } else if (kind === 'card') {
    const image = showcase[`${path}/showcase/static.svg`];
    if (image) return image;
  }
  return images[`${path}/${fighterKey}.svg`] ??
    images[`../assets/characters/${starterFighter.fighterKey}/level1/${starterFighter.fighterKey}.svg`];
}
