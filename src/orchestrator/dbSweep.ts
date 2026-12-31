/**
 * dbSweep.ts — The cleanup run over the shared database (appDb.ts): deletes
 * everything whose expiration has passed, from the listings, missions,
 * tombstones, blacklist, evidence and relay-blocks stores, in one transaction. It replaces a
 * timer per record: it runs once at app start and then every
 * SWEEP_INTERVAL_MS (the caller schedules it), and finds its work through
 * the `byExpiresAt` index instead of reading every record.
 *
 * It only touches the database. The ids of the deleted listings and
 * missions are returned so the caller can drop them from memory (cache,
 * result list, store) as well.
 */

import {
  getDb,
  IDX_EXPIRES_AT,
  STORE_BLACKLIST,
  STORE_EVIDENCE,
  STORE_LISTINGS,
  STORE_MISSIONS,
  STORE_RELAY_BLOCKS,
  STORE_TOMBSTONES,
} from './appDb';

/** How often the caller should run the sweep. */
export const SWEEP_INTERVAL_MS = 5 * 60 * 1000;

export interface SweepResult {
  /** Ids (`${author}:${dTag}`) of the listing records that were deleted. */
  listings: string[];
  /** Ids (`${author}:${dTag}`) of the mission records that were deleted. */
  missions: string[];
  /** Number of tombstone records deleted. */
  tombstones: number;
  /** Number of blacklist entries deleted. */
  blacklist: number;
  /** Number of relay blocks deleted. */
  relayBlocks: number;
}

/** Deletes every record whose `expiresAt` is `nowSecs` or earlier. */
export async function sweepExpired(nowSecs: number): Promise<SweepResult> {
  const db = await getDb();
  const result: SweepResult = { listings: [], missions: [], tombstones: 0, blacklist: 0, relayBlocks: 0 };
  const expired = IDBKeyRange.upperBound(nowSecs);

  // The transaction completes only after every request below has run, so
  // `result` is filled by the time `runTransaction` resolves.
  await db.runTransaction(
    [STORE_LISTINGS, STORE_MISSIONS, STORE_TOMBSTONES, STORE_BLACKLIST, STORE_EVIDENCE, STORE_RELAY_BLOCKS],
    'readwrite',
    (tx) => {
      const sweep = (storeName: string, collect: (keys: IDBValidKey[]) => void) => {
        const store = tx.objectStore(storeName);
        const request = store.index(IDX_EXPIRES_AT).getAllKeys(expired);

        request.onsuccess = () => {
          for (const key of request.result) store.delete(key);
          collect(request.result);
        };
      };

      sweep(STORE_LISTINGS, (keys) => {
        result.listings = keys.map(String);
      });
      sweep(STORE_MISSIONS, (keys) => {
        result.missions = keys.map(String);
      });
      sweep(STORE_TOMBSTONES, (keys) => {
        result.tombstones = keys.length;
      });
      sweep(STORE_BLACKLIST, (keys) => {
        result.blacklist = keys.length;
      });
      sweep(STORE_EVIDENCE, () => {});
      sweep(STORE_RELAY_BLOCKS, (keys) => {
        result.relayBlocks = keys.length;
      });
    },
  );

  return result;
}
