import type { WeaponId } from '../weapons/weapon-types';

type Point = { x: number; y: number };

export type PresentationCue =
  | ({ type: 'explosion'; radius: number; terrainHit: boolean; hitscan?: boolean; underwater?: boolean } & Point)
  | ({ type: 'teleport'; from: Point } & Point)
  | ({ type: 'shotgun-shot' | 'automatic-shot'; weaponId: WeaponId; angle: number; level: number; traces: Point[]; slot?: number } & Point)
  | ({ type: 'rocket-shot'; angle: number; slot?: number } & Point)
  | ({ type: 'rocket-trail' | 'automatic-impact' | 'footstep' | 'land' } & Point)
  | { type: 'rocket-start' | 'rocket-stop'; id: string }
  | { type: 'grenade-bounce'; gain?: number }
  | { type: 'water-splash'; projectile: boolean }
  | { type: 'weapon-switch'; slot?: number }
  | { type: 'grenade-tick' | 'terrain-hit' | 'character-hit' | 'timer-tick' }
  | { type: 'grenade-throw' | 'jump' | 'damage' | 'death' | 'turn-start' | 'victory' | 'defeat' };

export type EmitCue = (cue: PresentationCue) => void;
