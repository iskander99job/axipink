import type { matchMaker } from '@colyseus/core';
import type { MatchInfo } from '../src/network/protocol';

export type DuelProfile = Pick<MatchInfo['players'][number], 'name' | 'xp' | 'avatarUrl' | 'appearance'>;
export type DuelOperation = { id: string; slot: number };
export type SeatRequest = DuelOperation & { profile: DuelProfile; started: boolean };
export type DuelSeat = Awaited<ReturnType<typeof matchMaker.reserveSeatFor>>;
export type SeatResult = { seat: DuelSeat } | { error: 'return_expired' | 'duel_already_open' | 'room_missing' };
