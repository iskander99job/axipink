import { weapons } from './weapon-config';
import grenade from './assets/weapons/grenade/level1/weapon.config.json';
import shotgun from './assets/weapons/shotgun/level1/weapon.config.json';
import teleportGrenade from './assets/weapons/teleport_grenade/level1/weapon.config.json';
import uzi from './assets/weapons/uzi_neo_sport/level1/weapon.config.json';

export const weaponNames: Readonly<Record<string, string>> = {
  bazooka: weapons.bazooka.label,
  grenade: grenade.displayName,
  shotgun: shotgun.displayName,
  uzi_neo_sport: uzi.displayName,
  teleport_grenade: teleportGrenade.displayName,
};

export const levelIcons = import.meta.glob<string>('./assets/weapons/*/level[123]/icon.webp', {
  eager: true, query: '?url', import: 'default',
});
