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

// Colyseus 0.18 addresses room RPCs on $<roomId>, even when the driver
// has lost the listing. A missing listing alone does not permit a new room.
async function hasRoomChannel(id: string) {
  const channel = `$${id}`;
  return (await matchMaker.presence.channels(channel)).includes(channel);
}

let restoring: Promise<void> | undefined;
export function restoreRoomListings() {
  // Colyseus restores all rooms on this worker in one pass.
  return restoring ??= matchMaker.restoreMissingRoomCaches().finally(() => { restoring = undefined; });
}

async function findDuel(id: string): Promise<DuelListing | undefined> {
  let listing = await matchMaker.getRoomById(id);
  if (!listing && (matchMaker.getLocalRoomById(id) || await hasRoomChannel(id))) {
    await matchMaker.remoteRoomCall<CreatorRoom, 'restoreListing'>(id, 'restoreListing');
    listing = await matchMaker.getRoomById(id);
    if (!listing) throw Error('Не удалось восстановить запись комнаты дуэли.');
  }
  if (listing) checkListing(id, listing);
  return listing;
}

export async function reserveCreatorRoom({ id, slot, profile, started }: SeatRequest): Promise<SeatResult> {
  let listing = await findDuel(id);
  if (!listing) {
    if (started || matchMaker.state !== matchMaker.MatchMakerState.READY) return { error: 'room_missing' };
    // CreatorRoom sets roomId = inviteId. RedisDriver.insert atomically picks
    // the owner on concurrent creates and Colyseus returns the winning listing.
    listing = await matchMaker.createRoom(creatorRoom, { inviteId: id });
    checkListing(id, listing);
  }
  try {
    return await matchMaker.remoteRoomCall<CreatorRoom, 'reserveParticipant'>(id, 'reserveParticipant', [listing, slot, profile]);
  } catch (error) {
    // Waiting rooms have no active_battles row to trigger reconciliation.
    if (listing.processId !== matchMaker.processId) failedOwners.add(listing.processId);
    throw error;
  }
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

// Colyseus 0.18 uses p:<processId> for process IPC. A draining owner
// remains subscribed even after Colyseus removes it from matchmaking stats.
async function inspectProcesses() {
  const [stats, channels] = await Promise.all([matchMaker.stats.fetchAll(), matchMaker.presence.channels('p:*')]);
  const registered = new Set(stats.map(p => p.processId));
  const subscribed = new Set(channels.map(channel => channel.slice(2)));
  if (!subscribed.has(matchMaker.processId)) return;
  return { registered, subscribed };
}

// A crash during drain can leave listings without an entry in Colyseus stats.
// Keep only failed RPC owners until the next health check.
const failedOwners = new Set<string>();

export function startRoomMaintenance() {
  let timer: NodeJS.Timeout;
  let stopped = false;
  let absent = new Set<string>();

  async function check() {
    try {
      if (stopped || matchMaker.state !== matchMaker.MatchMakerState.READY) return;
      const owners = await inspectProcesses();
      if (!owners || !owners.registered.has(matchMaker.processId)) {
        absent.clear();
        // Recover after a Redis restart without scanning all rooms every 15s.
        if (owners) {
          await restoreRoomListings();
          await matchMaker.stats.persist(true);
        }
        return;
      }

      // healthCheckProcessId evicts on timeout. Probe only after two observations
      // without a subscription, never in the request that timed out.
      const candidates = new Set([...owners.registered, ...absent, ...failedOwners]);
      failedOwners.clear();
      const nextAbsent = new Set<string>();
      const probes: Promise<unknown>[] = [];
      for (const id of candidates) {
        if (owners.subscribed.has(id)) continue;
        if (absent.has(id)) probes.push(matchMaker.healthCheckProcessId(id));
        else nextAbsent.add(id);
      }
      absent = nextAbsent;
      await Promise.all(probes);
    } catch {
      absent.clear();
      if (!stopped) console.warn('Не удалось проверить процессы Colyseus. Повторим после восстановления связи.');
    } finally {
      if (!stopped) timer = setTimeout(check, 15_000).unref();
    }
  }

  timer = setTimeout(check, 15_000).unref();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

export async function inspectBattleAttempts(attempts: BattleAttempt[]): Promise<AttemptState[]> {
  // A local owner can still confirm a finish during a Redis outage.
  const lookup = attempts.filter(a => a.processId !== matchMaker.processId || !matchMaker.getLocalRoomById(a.id));
  const listings = await matchMaker.findRoomsByIds(lookup.map(a => a.id));
  let processes: ReturnType<typeof inspectProcesses> | undefined;
  return Promise.all(attempts.map(async ({ id, attemptId, processId }): Promise<AttemptState> => {
    if (processId === matchMaker.processId) {
      if (!matchMaker.getLocalRoomById(id)) return listings.has(id) ? 'unknown' : 'missing';
    } else {
      const listing = listings.get(id);
      if (listing) {
        checkListing(id, listing);
        if (listing.processId !== processId) return 'unknown';
      } else {
        const owners = await (processes ??= inspectProcesses());
        if (!owners?.registered.has(matchMaker.processId)) return 'unknown';
        if (!owners.subscribed.has(processId) && owners.registered.has(processId)) return 'unknown';
        // A live process can have disposed just this room. Check its Colyseus
        // room channel before treating a missing listing as a lost attempt.
        if (!await hasRoomChannel(id)) return 'missing';
      }
    }
    try {
      const state = await matchMaker.remoteRoomCall<CreatorRoom, 'attemptState'>(id, 'attemptState', [attemptId, processId]);
      // A new start has no PostgreSQL owner yet. Require the current listing,
      // including when the HTTP request was routed to the local room.
      if (state === 'ready' && (listings.get(id) ?? await findDuel(id))?.processId !== processId) return 'unknown';
      return state;
    } catch {
      if (processId !== matchMaker.processId) failedOwners.add(processId);
      return 'unknown';
    }
  }));
}
