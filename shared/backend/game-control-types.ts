import type { matchMaker } from '@colyseus/core';
import type { MatchInfo } from '../../client/network/protocol';
import type { DuelArsenal } from '../game/network/duel-arsenal';
import type { DuelResult } from '../game/network/duel-config';

export type DuelProfile = Pick<MatchInfo['players'][number], 'name' | 'xp' | 'avatarUrl' | 'appearance'>;
export type DuelOperation = { id: string; slot: number };
export type SeatRequest = DuelOperation & { profile: DuelProfile; started: boolean };
export type DuelSeat = Awaited<ReturnType<typeof matchMaker.reserveSeatFor>>;
export type SeatResult = { seat: DuelSeat } | { error: 'return_expired' | 'duel_already_open' | 'room_missing' };

export type GameIdentity = { instanceId: string; proof: string };
export type BattleAttempt = { id: string; attemptId: string };
export type RoomData = { expiresAt: number; mapId: string; profiles: [DuelProfile, DuelProfile] };
export const preparationModes = ['preview', 'occupancy', 'offer'] as const;
export type PreparationRequest = { id: string; mode: typeof preparationModes[number] };
export type PreparationResult = { expired: true } | { unsupportedWeapons: true } |
  { busy: readonly (string | null | undefined)[]; arsenal?: DuelArsenal };
export type StartRequest = BattleAttempt & { arsenal: DuelArsenal };
export type StartResult = PreparationResult | (BattleAttempt & { arsenal: DuelArsenal; fighterMaxHp: readonly [number, number] });

export const playedFinishReasons = ['victory', 'draw', 'surrender', 'reconnect_timeout', 'both_reconnect_timeout'] as const;
export type PlayedFinishReason = typeof playedFinishReasons[number];
export type FinishRequest = BattleAttempt & { reason: PlayedFinishReason; winnerSlot: 0 | 1 | null };
export type PlayedDuelResult = Exclude<DuelResult, { kind: string }>;
