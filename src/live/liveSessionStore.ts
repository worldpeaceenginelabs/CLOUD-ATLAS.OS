/**
 * liveSessionStore.ts — The running LIVE session on disk, so that a reload
 * (or a crash, or a second window) picks it up again. The machine's state is
 * plain JSON with absolute deadlines, so it is stored as it is, after every
 * step. Writes are kept in order: the last one wins, a clear is never
 * overtaken by an older save.
 */

import { getDb, STORE_LIVE_SESSION, type LiveSessionRecord } from '../orchestrator/appDb';
import type { LiveState } from './liveMatch';

const KEY = 'current';

let chain: Promise<void> = Promise.resolve();

function enqueue(job: () => Promise<void>): Promise<void> {
  chain = chain.then(job, job).catch(() => {});
  return chain;
}

export function saveLiveSession(state: LiveState): Promise<void> {
  // The copy is taken now: the state that is stored is the one of this step.
  const copy = JSON.parse(JSON.stringify(state));
  return enqueue(async () => {
    const db = await getDb();
    const record: LiveSessionRecord = { id: KEY, state: copy };
    await db.set(STORE_LIVE_SESSION, record);
  });
}

export function clearLiveSession(): Promise<void> {
  return enqueue(async () => {
    const db = await getDb();
    await db.delete(STORE_LIVE_SESSION, KEY);
  });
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
    Array.isArray(value.outbox) &&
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
