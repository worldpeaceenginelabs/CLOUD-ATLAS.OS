/**
 * liveSessionStore.ts — The running LIVE session on disk, so that a reload
 * (or a crash, or a second window) picks it up again. The machine's state is
 * plain JSON with absolute deadlines, so it is stored as it is, after every
 * step: together with the outbox, in one transaction (both or nothing).
 * Writes are kept in order: the last one wins.
 */

import { getDb, STORE_LIVE_SESSION, type LiveSessionRecord } from '../orchestrator/appDb';
import type { NostrEvent } from '../nostr';
import type { LiveOrder, LiveState } from './liveMatch';

const KEY = 'current';
/** The send orders: they outlive the session that gave them. */
const ORDERS_KEY = 'orders';

let chain: Promise<void> = Promise.resolve();

function enqueue(job: () => Promise<void>): Promise<void> {
  chain = chain.then(job, job).catch(() => {});
  return chain;
}

function looksLikeLiveState(value: any): value is LiveState {
  return (
    !!value &&
    typeof value === 'object' &&
    typeof value.dTag === 'string' &&
    typeof value.ownPubkey === 'string' &&
    (value.role === 'requester' || value.role === 'provider') &&
    typeof value.status === 'string' &&
    typeof value.geohash === 'string' &&
    typeof value.claimNo === 'number' &&
    Array.isArray(value.oldCells) &&
    typeof value.deadlines === 'object'
  );
}

/** The stored session, or null if there is none or it cannot be read. */
export async function loadLiveSession(): Promise<LiveState | null> {
  await chain;
  try {
    const db = await getDb();
    const row = await db.get<LiveSessionRecord>(STORE_LIVE_SESSION, KEY);
    return looksLikeLiveState(row?.state) ? row.state : null;
  } catch {
    return null;
  }
}

/**
 * The deletion of one of the own listings or missions: the signed marker. The entry is gone once every section has
 * confirmed it (`done`); the relays that had confirmed the entry (`also`) get it until each has, or it has run out.
 */
export interface StoredDeleteOrder {
  kind: 'delete';
  id: string;
  from: string;
  event: NostrEvent;
  done: boolean;
  also: string[];
}

/**
 * What undoes a publish that is under way: a marker for a new entry, the version before for an edited mission. It
 * rests (`held`) until it is known whether every section took the entry, and is sent if not.
 */
export interface StoredRollbackOrder {
  kind: 'rollback';
  id: string;
  from: string;
  event: NostrEvent;
  held: boolean;
  /** The title of what was being published, for the message after an interruption. */
  title: string;
}

export type StoredOrder = StoredLiveOrder | StoredDeleteOrder | StoredRollbackOrder;

/** An order that has not been delivered yet, with what the sender needs to build the event later. */
export interface StoredLiveOrder extends LiveOrder {
  id: string;
  /** The pubkey that gave the order: it is only sent while that key is in use. */
  from: string;
  /** The end event has to be newer than the position it replaces. */
  notBefore: number;
  /** When the order was given, validated time; null if there was none. */
  since: number | null;
}

export async function loadLiveOrders(): Promise<StoredOrder[]> {
  await chain;
  try {
    const db = await getDb();
    const row = await db.get<LiveSessionRecord>(STORE_LIVE_SESSION, ORDERS_KEY);
    return Array.isArray(row?.state) ? (row.state as StoredOrder[]) : [];
  } catch {
    return [];
  }
}

/**
 * One step, one write: the ride and the outbox. `session` null: there is no ride any more; undefined: the stored one
 * stays as it is (it has not been judged yet).
 */
export function saveLive(session: LiveState | null | undefined, orders: StoredOrder[]): Promise<void> {
  // The copies are taken now: what is stored is the state of this step.
  const ride = session && JSON.parse(JSON.stringify(session));
  const outbox = JSON.parse(JSON.stringify(orders));
  return enqueue(async () => {
    const db = await getDb();
    await db.runTransaction(STORE_LIVE_SESSION, 'readwrite', (tx) => {
      const store = tx.objectStore(STORE_LIVE_SESSION);
      const put = (record: LiveSessionRecord) => store.put(record);
      if (ride) put({ id: KEY, state: ride });
      else if (session === null) store.delete(KEY);
      put({ id: ORDERS_KEY, state: outbox });
    });
  });
}
