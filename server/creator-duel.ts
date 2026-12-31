import { matchMaker } from '@colyseus/core';
import type { CreatorRoom } from './duel-room';
import type { BattleAttempt, SeatRequest, SeatResult } from '../shared/backend/game-control-types';

export const creatorRoom = 'creator-duel';
export type DuelListing = Awaited<ReturnType<typeof matchMaker.getRoomById>>;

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

export function isPendingStart(id: string, attemptId: string) {
  return pendingStarts.get(id)?.attemptId === attemptId;
}

export function canStartBattleAttempt({ id, attemptId }: BattleAttempt) {
  const pending = pendingStarts.get(id);
  return pending?.attemptId === attemptId && !pending.canceling && pending.ready();
}

export function canCancelBattleAttempt({ id, attemptId }: BattleAttempt) {
  const pending = pendingStarts.get(id);
  return pending?.attemptId === attemptId && pending.canceling;
}

function checkListing(id: string, listing: DuelListing) {
  if (listing.roomId !== id || listing.name !== creatorRoom || !listing.private) {
    throw Error('Некорректная запись приватной комнаты дуэли.');
  }
}

async function findDuel(id: string): Promise<DuelListing | undefined> {
  let listing = await matchMaker.getRoomById(id);
  // Redis can lose its cache while the local simulation is still running.
  if (!listing && matchMaker.getLocalRoomById(id)) {
    await matchMaker.restoreMissingRoomCaches();
    listing = await matchMaker.getRoomById(id);
    if (!listing) throw Error('Не удалось восстановить запись комнаты дуэли.');
  }
  if (listing) checkListing(id, listing);
  return listing;
}

export async function reserveCreatorRoom({ id, slot, profile, started }: SeatRequest): Promise<SeatResult> {
  let listing = await findDuel(id);
  if (!listing) {
    if (started || pendingStarts.has(id)) return { error: 'room_missing' };
    // CreatorRoom sets roomId = inviteId. RedisDriver.insert atomically picks
    // the owner on concurrent creates and Colyseus returns the winning listing.
    listing = await matchMaker.createRoom(creatorRoom, { inviteId: id });
    checkListing(id, listing);
  }
  return matchMaker.remoteRoomCall<CreatorRoom, 'reserveParticipant'>(id, 'reserveParticipant', [listing, slot, profile]);
}

export async function canReturn(id: string, slot: number) {
  if (!await findDuel(id)) return false;
  return matchMaker.remoteRoomCall<CreatorRoom, 'canReturn'>(id, 'canReturn', [slot]);
}

export async function surrenderCreatorDuel(id: string, slot: number) {
  if (!await findDuel(id)) return;
  // Saving the result can outlast Colyseus' default two-second IPC timeout.
  await matchMaker.remoteRoomCall<CreatorRoom, 'surrenderFromLobby'>(id, 'surrenderFromLobby', [slot], 10_000);
}

export async function inspectBattleAttempts(attempts: BattleAttempt[]) {
  const listings = await matchMaker.findRoomsByIds(attempts.map(({ id }) => id));
  return Promise.all(attempts.map(async ({ id, attemptId, processId }) => {
    if (processId === matchMaker.processId && isPendingStart(id, attemptId)) return true;
    const listing = listings.get(id);
    if (listing) checkListing(id, listing);
    else if (!matchMaker.getLocalRoomById(id)) return false;
    // A failed call must abort reconciliation, never count as a lost battle.
    return matchMaker.remoteRoomCall<CreatorRoom, 'hasAttempt'>(id, 'hasAttempt', [attemptId, processId]);
  }));
}
