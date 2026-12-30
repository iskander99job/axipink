export { weaponNames } from './weapon-catalog';

export const levelIcons = import.meta.glob<string>('../assets/weapons/*/level*/icon.webp', {
  eager: true, query: '?url', import: 'default',
});
