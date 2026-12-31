import { discoverWeaponLevels, generateWeaponRegistry } from './weapon-levels.mjs';

const levels = await discoverWeaponLevels({ includeArt: process.argv.includes('--client') });
await generateWeaponRegistry(levels);
