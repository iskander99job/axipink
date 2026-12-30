import { matchMaker } from '@colyseus/core';
import type { CreatorRoom } from './duel-room';
import type { BattleAttempt, SeatRequest, SeatResult } from './game-control-types';
import { duelConfig } from '../src/network/duel-config';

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

export function isBattleAttemptLive({ id, attemptId }: BattleAttempt) {
  const room = matchMaker.getLocalRoomById(id) as CreatorRoom | undefined;
  return room?.hasAttempt(attemptId) === true;
}

export function canStartBattleAttempt({ id, attemptId }: BattleAttempt) {
  const room = matchMaker.getLocalRoomById(id) as CreatorRoom | undefined;
  return room?.canStartAttempt(attemptId) === true;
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
  const listing = await (started ? rooms.get(id) : getRoom(id));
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
