import { matchMaker } from '@colyseus/core';
import type { CreatorRoom } from './duel-room';
import type { AttemptState, BattleAttempt, SeatRequest, SeatResult } from '../shared/backend/game-control-types';

export const creatorRoom = 'creator-duel';
export type DuelListing = Awaited<ReturnType<typeof matchMaker.getRoomById>>;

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
    if (started) return { error: 'room_missing' };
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

// A Redis restart can erase listings and stats before live processes republish them.
// Check the same process channels as Colyseus 0.18's healthCheckAllProcesses,
// without evicting any process on a transient IPC failure.
async function inspectProcesses() {
  const [stats, channels] = await Promise.all([matchMaker.stats.fetchAll(), matchMaker.presence.channels('p:*')]);
  const registered = new Set(stats.map(p => p.processId));
  const subscribed = new Set(channels.map(channel => channel.slice(2)));
  if (!registered.has(matchMaker.processId) || !subscribed.has(matchMaker.processId)) return;
  return { registered, subscribed };
}

export async function inspectBattleAttempts(attempts: BattleAttempt[]): Promise<AttemptState[]> {
  const listings = await matchMaker.findRoomsByIds(attempts.map(({ id }) => id));
  let processes: ReturnType<typeof inspectProcesses> | undefined;
  return Promise.all(attempts.map(async ({ id, attemptId, processId }): Promise<AttemptState> => {
    const listing = listings.get(id);
    if (listing) {
      checkListing(id, listing);
      if (listing.processId !== processId) return 'unknown';
    } else if (!matchMaker.getLocalRoomById(id)) {
      if (processId === matchMaker.processId) return 'missing';
      const owners = await (processes ??= inspectProcesses());
      if (!owners) return 'unknown';
      if (!owners.subscribed.has(processId)) return owners.registered.has(processId) ? 'unknown' : 'missing';
    }
    // A subscribed room is reachable by ID even without its listing.
    // An IPC failure leaves this attempt unresolved without blocking other rooms.
    return matchMaker.remoteRoomCall<CreatorRoom, 'attemptState'>(id, 'attemptState', [attemptId, processId])
      .catch(() => 'unknown' as const);
  }));
}
