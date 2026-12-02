/**
 * coverageStore.ts — Persists the per-segment coverage (see coverage.ts) in
 * the `coverage` store of the shared database (appDb.ts), one record per
 * segment, so that a change to one segment writes only that segment.
 * Small by construction: a few intervals per segment, pruned to the
 * listing lifetime on every load and save. Any failure reads as "nothing
 * covered" or "not saved", which only means a stretch is loaded again.
 */

import { pruneBefore, type Interval } from './coverage';
import { getDb, STORE_COVERAGE, type CoverageRecord } from './appDb';

export type CoverageBySegment = Record<string, Interval[]>;

function isInterval(v: unknown): v is Interval {
  return (
    Array.isArray(v) &&
    v.length === 2 &&
    typeof v[0] === 'number' &&
    typeof v[1] === 'number'
  );
}

/** Loads the coverage of all segments; segments with nothing left inside the horizon are dropped from the store too. */
export async function loadCoverage(horizon: number): Promise<CoverageBySegment> {
  try {
    const db = await getDb();
    const rows = await db.getAll<CoverageRecord>(STORE_COVERAGE);
    const out: CoverageBySegment = {};
    const empty: string[] = [];

    for (const row of rows) {
      const list = Array.isArray(row.intervals) ? row.intervals.filter(isInterval) : [];
      const pruned = pruneBefore(list, horizon);

      if (pruned.length > 0) out[row.segment] = pruned;
      else empty.push(row.segment);
    }

    if (empty.length > 0) {
      db.runTransaction(STORE_COVERAGE, 'readwrite', (tx) => {
        const store = tx.objectStore(STORE_COVERAGE);
        for (const segment of empty) store.delete(segment);
      }).catch(() => {});
    }

    return out;
  } catch {
    return {};
  }
}

/** Saves the coverage of one segment (or removes it when nothing is left inside the horizon). */
export async function saveCoverageSegment(
  segment: string,
  intervals: Interval[],
  horizon: number,
): Promise<void> {
  try {
    const db = await getDb();
    const pruned = pruneBefore(intervals, horizon);

    if (pruned.length > 0) {
      const record: CoverageRecord = { segment, intervals: pruned };
      await db.set(STORE_COVERAGE, record);
    } else {
      await db.delete(STORE_COVERAGE, segment);
    }
  } catch {
    // Not saved: the stretch is loaded again after the next start.
  }
}
