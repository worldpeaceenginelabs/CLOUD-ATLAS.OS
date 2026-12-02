/**
 * listingPersistence.ts — The local persistence layer for LISTING mode
 * (orchestrator-prompt.md §3.5). Built on the shared database of appDb.ts:
 * it knows that listing records live in the `listings` store under their
 * logical id (`${author}:${dTag}`). It does NOT know about Nostr events,
 * relays or discovery — it never decides *what* gets persisted or *when*.
 * This module exists only for LISTING; LIVE has no persistence layer at
 * all (see orchestrator-prompt.md §11).
 */

import { getDb, STORE_LISTINGS } from './appDb';
import type { ListingRecord } from './appStore';

/** Persists (creates or overwrites) one listing record under its logical id. */
export async function saveListing(record: ListingRecord): Promise<void> {
  const db = await getDb();
  await db.set(STORE_LISTINGS, record);
}

/** Removes one listing record, if present. No-op if it was never persisted. */
export async function deleteListing(id: string): Promise<void> {
  const db = await getDb();
  await db.delete(STORE_LISTINGS, id);
}

/** Returns every currently persisted listing record — used once at startup to hydrate the store from local cache. */
export async function loadAllListings(): Promise<ListingRecord[]> {
  const db = await getDb();
  return db.getAll<ListingRecord>(STORE_LISTINGS);
}
