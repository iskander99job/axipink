import { matchMaker } from '@colyseus/core';
import type { CreatorRoom } from './duel-room';
import type { BattleAttempt, SeatRequest, SeatResult } from '../shared/backend/game-control-types';
import { duelConfig } from '../shared/game/network/duel-config';

export const creatorRoom = 'creator-duel';
const rooms = new Map<string, Promise<Awaited<ReturnType<typeof matchMaker.createRoom>>>>();

const returns = new Map<string, number>();
export function rememberDisconnect(id: string, slot: number) {
  const key = id + ':' + slot;
  if (returns.has(key)) return;
  const timeout = duelConfig.reconnectSeconds * 1000;
  const deadline = Date.now() + timeout;
  returns.set(key, deadline);
}
export function returnDeadline(id: string, slot: number) { return returns.get(id + ':' + slot); }
export function canReturn(id: string, slot: number) { return (returns.get(id + ':' + slot) ?? 0) > Date.now(); }
export function clearReturn(id: string, slot: number) { returns.delete(id + ':' + slot); }

export async function surrenderCreatorDuel(id: string, slot: number) {
  const room = matchMaker.getLocalRoomById(id) as CreatorRoom | undefined;
  await room?.surrenderFromLobby(slot);
}

type PendingStart = { attemptId: string; ready: () => boolean; canceling: boolean };

// Keep the attempt visible until its HTTP request settles, even if Colyseus
// disposes the room while registration or cancellation is in flight.
const pendingStarts = new Map<string, PendingStart>();

export function trackDuelStart({ id, attemptId }: BattleAttempt, ready: () => boolean) {
  if (pendingStarts.has(id)) throw Error('Предыдущая попытка старта ещё не завершена.');
  const pending: PendingStart = { attemptId, ready, canceling: false };
  pendingStarts.set(id, pending);
  return {
    cancel() { pending.canceling = true; },
    release() { pendingStarts.delete(id); },
  };
}

export function isBattleAttemptLive({ id, attemptId }: BattleAttempt) {
  if (pendingStarts.get(id)?.attemptId === attemptId) return true;
  const room = matchMaker.getLocalRoomById(id) as CreatorRoom | undefined;
  return room?.hasAttempt(attemptId) === true;
}

export function canStartBattleAttempt({ id, attemptId }: BattleAttempt) {
  const pending = pendingStarts.get(id);
  return pending?.attemptId === attemptId && !pending.canceling && pending.ready();
}

export function canCancelBattleAttempt({ id, attemptId }: BattleAttempt) {
  const pending = pendingStarts.get(id);
  return pending?.attemptId === attemptId && pending.canceling;
}

export function releaseCreatorRoom(id: string) { rooms.delete(id); clearReturn(id, 0); clearReturn(id, 1); }

function getRoom(id: string) {
  const existing = rooms.get(id);
  if (existing) return existing;
  const room = matchMaker.createRoom(creatorRoom, { inviteId: id }).catch(error => {
    if (rooms.get(id) === room) rooms.delete(id);
    throw error;
  });
  rooms.set(id, room);
  return room;
}

export class ReturnExpiredError extends Error {}

export async function reserveCreatorRoom({ id, slot, profile, started }: SeatRequest): Promise<SeatResult> {
  const deadline = returnDeadline(id, slot);
  if (deadline !== undefined && deadline <= Date.now()) return { error: 'return_expired' };
  const listing = await (started || pendingStarts.has(id) ? rooms.get(id) : getRoom(id));
  if (!listing) return { error: 'room_missing' };
  const room = matchMaker.getLocalRoomById(listing.roomId) as CreatorRoom | undefined;
  if (!room) return { error: 'room_missing' };
  try {
    const seat = await room.reserveParticipant(listing, slot, profile);
    return seat ? { seat } : { error: 'duel_already_open' };
  } catch (error) {
    if (error instanceof ReturnExpiredError) return { error: 'return_expired' };
    throw error;
  }
}
