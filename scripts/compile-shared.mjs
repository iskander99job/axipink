import { compileMaps } from './compile-map.mjs';
import { generateWeaponRegistry } from './weapon-levels.mjs';
import { sharedDir, writeManifest } from './generated.mjs';

await compileMaps();
await generateWeaponRegistry();
await writeManifest(sharedDir);
