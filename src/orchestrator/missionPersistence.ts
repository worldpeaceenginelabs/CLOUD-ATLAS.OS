/**
 * missionPersistence.ts — The local persistence layer for Missions,
 * structured exactly like listingPersistence.ts and built on the same
 * shared database of appDb.ts: mission records live in the `missions`
 * store under their logical id (`${author}:${dTag}`). Knows nothing about
 * Nostr, relays or discovery, and does not decide *when* to persist.
 */

import { getDb, STORE_MISSIONS } from './appDb';
import type { MissionRecord } from './appStore';

/** Persists (creates or overwrites) one mission record under its logical id. */
export async function saveMission(record: MissionRecord): Promise<void> {
  const db = await getDb();
  await db.set(STORE_MISSIONS, record);
}

/** Removes one mission record, if present. No-op if it was never persisted. */
export async function deleteMission(id: string): Promise<void> {
  const db = await getDb();
  await db.delete(STORE_MISSIONS, id);
}

/** Returns every currently persisted mission record — used once at startup to hydrate the store from local cache. */
export async function loadAllMissions(): Promise<MissionRecord[]> {
  const db = await getDb();
  return db.getAll<MissionRecord>(STORE_MISSIONS);
}
