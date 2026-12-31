import { compileMaps } from './compile-map.mjs';
import { generateWeaponRegistry } from './weapon-levels.mjs';

await compileMaps();
await generateWeaponRegistry();
