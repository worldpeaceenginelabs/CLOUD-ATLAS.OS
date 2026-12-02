/**
 * syncCursorStore.ts — Persists, per relay, the start of its last completed
 * mission sync, in the `sync-cursors` store of the shared database
 * (appDb.ts). A missing or unreadable cursor only makes the next sync
 * start from the full window instead of from where the last one began.
 */

import { getDb, STORE_SYNC_CURSORS, type SyncCursorRecord } from './appDb';

/** The cursor of one relay in unix seconds, or `undefined` if it has none. */
export async function getSyncCursor(relayUrl: string): Promise<number | undefined> {
  try {
    const db = await getDb();
    const row = await db.get<SyncCursorRecord>(STORE_SYNC_CURSORS, relayUrl);
    return typeof row?.at === 'number' ? row.at : undefined;
  } catch {
    return undefined;
  }
}

export async function saveSyncCursor(relayUrl: string, unixSecs: number): Promise<void> {
  try {
    const db = await getDb();
    const record: SyncCursorRecord = { relayUrl, at: unixSecs };
    await db.set(STORE_SYNC_CURSORS, record);
  } catch {
    // Not saved: the next sync starts from the full window.
  }
}
