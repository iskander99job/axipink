import type { FighterAction, FighterSelection } from '../../shared/api/fighters';

export const starterFighter: Readonly<FighterSelection> = { fighterKey: 'bear', skin: 1 };

export type RequestFighters = (action?: FighterAction, signal?: AbortSignal) => Promise<Response>;
