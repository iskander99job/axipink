type Point = { x: number; y: number };

export type PresentationCue =
  | ({ type: 'explosion'; radius: number; terrainHit: boolean } & Point)
  | ({ type: 'teleport'; from: Point } & Point)
  | ({ type: 'shotgun-shot' | 'uzi-shot'; angle: number; level: number; traces: Point[]; slot?: number } & Point)
  | ({ type: 'rocket-shot'; angle: number; slot?: number } & Point)
  | ({ type: 'rocket-trail' | 'uzi-impact' | 'footstep' | 'land' } & Point)
  | { type: 'rocket-start' | 'rocket-stop'; id: string }
  | { type: 'grenade-throw' | 'grenade-bounce' | 'jump' | 'damage' | 'death' | 'turn-start' | 'victory' | 'defeat' };

export type EmitCue = (cue: PresentationCue) => void;
