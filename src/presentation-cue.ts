type Point = { x: number; y: number };

export type PresentationCue =
  | { type: 'hitscan-volley'; weapon: string; from: Point; ends: Point[]; angle: number; slot: number }
  | { type: 'teleport'; from: Point; to: Point }
  | ({ type: 'explosion'; radius: number; terrainHit: boolean } & Point)
  | ({ type: 'terrain-tool-dust'; direction: -1 | 1 } & Point)
  | ({ type: 'rocket-shot'; angle: number } & Point)
  | ({ type: 'rocket-trail' | 'footstep' | 'land' } & Point)
  | { type: 'rocket-start' | 'rocket-stop'; id: string }
  | { type: 'grenade-throw' | 'grenade-bounce' | 'jump' | 'damage' | 'death' | 'turn-start' | 'victory' | 'defeat' };

export type EmitCue = (cue: PresentationCue) => void;
