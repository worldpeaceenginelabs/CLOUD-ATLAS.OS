/**
 * tombstoneCheck.ts — Builds the question "what is on these slots now?". An
 * entry and its tombstone share author, kind and `d` tag (the slot), so this
 * one question answers both: whether an entry we hold was deleted or replaced
 * by another, and what a slot holds that we do not have yet. It serves the
 * search, the mission sync, publishing and links. Pure.
 */

import type { NostrFilter } from '../nostr';

export interface SlotKey {
  author: string;
  dTag: string;
}

/** Entries per request. */
const SLOT_BLOCK = 100;

/**
 * One request per block of `keys`: one filter per slot, with the authors of
 * the block who have something there. `since`: the oldest `created_at` that
 * can still matter.
 */
export function slotQueries(keys: readonly SlotKey[], kind: number, since: number): NostrFilter[][] {
  const queries: NostrFilter[][] = [];

  for (let i = 0; i < keys.length; i += SLOT_BLOCK) {
    const authors = new Map<string, Set<string>>();

    for (const { author, dTag } of keys.slice(i, i + SLOT_BLOCK)) {
      if (!authors.has(dTag)) authors.set(dTag, new Set());
      authors.get(dTag)!.add(author);
    }

    queries.push([...authors].map(([dTag, who]) => ({ kinds: [kind], authors: [...who], '#d': [dTag], since })));
  }

  return queries;
}
