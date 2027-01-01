/**
 * appDb.ts — The one IndexedDB database of the app: schema, connection and
 * the record shapes of the stores that do not have a type elsewhere.
 * Built on the generic idb.ts; it knows the store names, key paths and
 * indexes, but nothing about Nostr, relays or what gets persisted when —
 * that is up to the callers (listingPersistence.ts, missionPersistence.ts,
 * coverageStore.ts, relays.ts, dbSweep.ts and, later, the receive
 * pipeline).
 *
 * WHY ONE DATABASE
 * IndexedDB transactions only span the stores of one database. Writing a
 * tombstone and deleting the entity it retires (or blacklisting a pubkey
 * and deleting all its records) must commit or abort together, so those
 * stores live side by side here. The key store (keyManager.ts) keeps its
 * own database on purpose and is not touched.
 *
 * STORES
 *   listings    ListingRecord, key `id` (`${author}:${dTag}`)
 *   missions    MissionRecord, key `id` (`${author}:${dTag}`)
 *   tombstones  TombstoneRecord, key `id` (`${kind}:${author}:${dTag}`)
 *   blacklist   BlacklistRecord, key `pubkey`
 *   coverage    CoverageRecord, key `segment`
 *   relay-blocks RelayBlockRecord, key `url` (added in version 2)
 *   live-session LiveSessionRecord, key `id` (added in version 3): the one running LIVE session
 *   device      DeviceRecord, key `key` (added in version 4): what this device remembers (hints seen, choices made)
 *   relays      RelayRecord, key `url` (added in version 5): what differs from the relay list the app starts with
 *
 * INDEXES
 *   byEventId    (listings, missions, tombstones; unique) "do we already
 *                have this event id?" and the unique constraint on it
 *   byExpiresAt  (listings, missions, tombstones, blacklist, relay-blocks) the cleanup
 *                run deletes by range instead of reading everything
 *   byAuthor     (listings, missions, tombstones) delete everything of a
 *                pubkey when it is blacklisted
 *   byAt         (blacklist) oldest entries first, for the size limit
 *
 * LEGACY DATA
 * The two databases this one replaces (`app-listings`, `app-missions`) and
 * the localStorage keys for the listing coverage and the mission sync
 * cursors are removed on first use. The records are caches of what the
 * relays hold and come back from there. The coverage and the cursors say
 * "this stretch of time is loaded", which is only true for the records
 * they belong to, so they go together with them.
 */

import { IdbDatabase, type IdbSchema } from '../idb';
import type { Interval } from './coverage';
import type { NostrEvent } from '../nostr';

export const DB_NAME = 'cloudatlas';
/**
 * Version 1: listings, missions, tombstones, blacklist, coverage, sync-cursors.
 * Version 2: relay-blocks.
 * Version 3: live-session.
 * Version 4: device.
 * Version 5: relays. Version 6: what the diagnosis window shows (evidence, log).
 * The upgrade only adds what is missing; existing stores and their data stay as they are.
 */
export const DB_VERSION = 6;

export const STORE_LISTINGS = 'listings';
export const STORE_MISSIONS = 'missions';
export const STORE_TOMBSTONES = 'tombstones';
export const STORE_BLACKLIST = 'blacklist';
export const STORE_COVERAGE = 'coverage';
export const STORE_RELAY_BLOCKS = 'relay-blocks';
export const STORE_LIVE_SESSION = 'live-session';
export const STORE_DEVICE = 'device';
export const STORE_RELAYS = 'relays';
export const STORE_EVIDENCE = 'evidence';
export const STORE_LOG = 'log';

export const IDX_EVENT_ID = 'byEventId';
export const IDX_EXPIRES_AT = 'byExpiresAt';
export const IDX_AUTHOR = 'byAuthor';
export const IDX_BLACKLISTED_AT = 'byAt';

/** A blacklist entry is dropped this long after it was made. */
export const BLACKLIST_TTL_SECS = 90 * 86400;
/** A relay that delivered something no honest relay delivers is not used for this long. */
export const RELAY_BLOCK_SECS = 24 * 3600;
/** The blacklist never holds more entries than this; the oldest go first. */
export const BLACKLIST_MAX_ENTRIES = 50_000;
/** How many of the newest blocks by the app keep the event that caused them. */
export const EVIDENCE_MAX_ENTRIES = 1000;
/** The reason of a block the person made. */
export const BLOCKED_BY_USER = 'blocked by the user';

/**
 * What a received tombstone leaves behind, so that older versions of the
 * entity it retired are still recognised as outdated after the entity
 * itself is gone. `expiresAt` is the tombstone's own expiration.
 */
export interface TombstoneRecord {
  /** `${kind}:${author}:${dTag}` — see `tombstoneId`. */
  id: string;
  kind: number;
  author: string;
  dTag: string;
  /** The tombstone event's id. */
  eventId: string;
  /** Unix seconds. The tombstone event's `created_at`. */
  createdAt: number;
  /** Unix seconds. The tombstone event's `expiration`. */
  expiresAt: number;
}

export interface BlacklistRecord {
  pubkey: string;
  /** Unix seconds. When the pubkey was blacklisted. */
  at: number;
  /** Unix seconds. `at` + BLACKLIST_TTL_SECS. */
  expiresAt: number;
  /** The rule that was broken, or BLOCKED_BY_USER. */
  reason: string;
}

/** The event a pubkey was blocked for, complete as it arrived. */
export interface EvidenceRecord {
  pubkey: string;
  /** As in the blacklist entry. */
  at: number;
  expiresAt: number;
  event: NostrEvent;
  /** What the rule was broken in, where the event itself carries it encrypted (LIVE positions and accepts). */
  decrypted?: string;
}

/** One line of the diagnosis log. */
export interface LogRecord {
  seq: number;
  /** Validated time in unix seconds, or null as long as there was none. */
  time: number | null;
  text: string;
  /** How often the same line came in a row. */
  count: number;
}

export interface RelayBlockRecord {
  /** The relay's URL, exactly as it is configured. */
  url: string;
  /** What it delivered, for the log. */
  reason: string;
  /** Unix seconds. When the relay was blocked. */
  at: number;
  /** Unix seconds. `at` + RELAY_BLOCK_SECS. */
  expiresAt: number;
}

/** `current`: the running LIVE session, as the machine's own JSON state (at most one). `orders`: messages of LIVE still to be delivered. */
export interface LiveSessionRecord {
  id: 'current' | 'orders';
  state: unknown;
}

/** One thing this device remembers; `key` names it (see DeviceMemos in deviceStore.ts), `value` is stored as it is. */
export interface DeviceRecord {
  key: string;
  value: unknown;
}

export interface CoverageRecord {
  segment: string;
  intervals: Interval[];
}

/** A relay that was added, or one of the start list that has had errors or has a relay event due (see relays.ts). */
export interface RelayRecord {
  url: string;
  /** Errors in a row. */
  strikes: number;
  /** Unix seconds of the newest counted error. */
  errorAt: number;
  /** Unix seconds at which a relay event for it is due, or null. */
  sendAt: number | null;
}

/** The key under which a tombstone is stored: one per kind and entity. */
export function tombstoneId(kind: number, author: string, dTag: string): string {
  return `${kind}:${author}:${dTag}`;
}

const entityIndexes = [
  { name: IDX_EVENT_ID, keyPath: 'eventId', unique: true },
  { name: IDX_EXPIRES_AT, keyPath: 'expiresAt' },
  { name: IDX_AUTHOR, keyPath: 'author' },
];

const SCHEMA: IdbSchema = {
  name: DB_NAME,
  version: DB_VERSION,
  stores: [
    { name: STORE_LISTINGS, keyPath: 'id', indexes: entityIndexes },
    { name: STORE_MISSIONS, keyPath: 'id', indexes: entityIndexes },
    { name: STORE_TOMBSTONES, keyPath: 'id', indexes: entityIndexes },
    {
      name: STORE_BLACKLIST,
      keyPath: 'pubkey',
      indexes: [
        { name: IDX_EXPIRES_AT, keyPath: 'expiresAt' },
        { name: IDX_BLACKLISTED_AT, keyPath: 'at' },
      ],
    },
    { name: STORE_COVERAGE, keyPath: 'segment' },
    { name: STORE_RELAY_BLOCKS, keyPath: 'url', indexes: [{ name: IDX_EXPIRES_AT, keyPath: 'expiresAt' }] },
    { name: STORE_LIVE_SESSION, keyPath: 'id' },
    { name: STORE_DEVICE, keyPath: 'key' },
    { name: STORE_RELAYS, keyPath: 'url' },
    {
      name: STORE_EVIDENCE,
      keyPath: 'pubkey',
      indexes: [
        { name: IDX_EXPIRES_AT, keyPath: 'expiresAt' },
        { name: IDX_BLACKLISTED_AT, keyPath: 'at' },
      ],
    },
    { name: STORE_LOG, keyPath: 'seq' },
  ],
};

const LEGACY_DATABASES = ['app-listings', 'app-missions'];
const LEGACY_LOCAL_STORAGE_KEYS = ['cloudatlas.listingCoverage', 'cloudatlas.missionSyncCursors'];

/**
 * Removes the data of the storage this database replaced. Best effort and
 * never waited for: deleting a database that another open tab still holds
 * only completes once that tab lets go, and must not hold up the start.
 */
function removeLegacyStorage(): void {
  try {
    for (const key of LEGACY_LOCAL_STORAGE_KEYS) localStorage.removeItem(key);
  } catch {
    // localStorage unavailable: nothing to remove.
  }

  for (const name of LEGACY_DATABASES) {
    IdbDatabase.deleteDatabase(name).catch(() => {});
  }
}

let dbPromise: Promise<IdbDatabase> | null = null;

/** The shared connection; opened on first use, which also clears the legacy storage. */
export function getDb(): Promise<IdbDatabase> {
  if (!dbPromise) {
    removeLegacyStorage();
    dbPromise = IdbDatabase.open(SCHEMA).catch((err) => {
      // Let the next call try again instead of keeping a failed open forever.
      dbPromise = null;
      throw err;
    });
  }
  return dbPromise;
}
