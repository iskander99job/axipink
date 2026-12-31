import type { DuelSeat } from '../api/duel-seat';
import type { DuelArsenal } from '../game/network/duel-arsenal';
import { interruptedDuel, type DuelResult } from '../game/network/duel-config';
import type { DuelProfile } from '../game/network/duel-profile';

export type DuelOperation = { id: string; slot: number };
export type SeatRequest = DuelOperation & { profile: DuelProfile; started: boolean };
export type SeatResult = { seat: DuelSeat } | { error: 'return_expired' | 'duel_already_open' | 'room_missing' };

export const attemptStates = ['ready', 'canceling', 'live', 'finishing', 'interrupting', 'missing', 'unknown'] as const;
export type AttemptState = typeof attemptStates[number];
export type BattleAttempt = { id: string; attemptId: string; processId: string };
export type RoomData = { expiresAt: number; mapId: string; profiles: [DuelProfile, DuelProfile] };
export type ArsenalResult = { expired: true } | { arsenal: DuelArsenal };
export type StartRequest = BattleAttempt & { arsenal: DuelArsenal };
export type StartResult = ArsenalResult | { busy: readonly (string | null | undefined)[] } |
  (BattleAttempt & { arsenal: DuelArsenal; fighterMaxHp: readonly [number, number] });

export const finishReasons = ['victory', 'draw', 'surrender', 'reconnect_timeout', 'both_reconnect_timeout', interruptedDuel] as const;
export type FinishRequest = BattleAttempt & (
  | { reason: Exclude<typeof finishReasons[number], typeof interruptedDuel>; winnerSlot: 0 | 1 | null }
  | { reason: typeof interruptedDuel; winnerSlot: null }
);
export type PlayedDuelResult = Exclude<DuelResult, { kind: string }>;
