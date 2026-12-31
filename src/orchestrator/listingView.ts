/**
 * listingView.ts — A listing search and its result list: which listings belong
 * to it, what it asks the relays, under which key it remembers what is loaded,
 * and the rows the list component renders. Pure.
 */

import type { ListingRecord, ListingViewRow } from './appStore';
import type { Gap } from './coverage';
import { buildFilter, type NostrFilter } from '../nostr';
import { encode } from './geohash';
import {
  LISTING_KIND,
  describeLocalTime,
  listingModelOf,
  offerSearchValues,
  querySearchValues,
} from './SharedValidationRules';
import { categoryLabel, detailsFor, type InteractionMode } from '../hexmenu/domains';

/** What one search looks for, and where. */
export interface ListingSearch {
  /** 'map': on-site search, results are drawn on the globe. 'online': worldwide, results are listed only. */
  mode: 'map' | 'online';
  model: string;
  /** The content of the search as the HexMenu gave it: categories, AnyPay, destination, day. */
  content: Record<string, unknown>;
  /** Map only: which of the two cells the list currently looks at. */
  scope: 'nearby' | 'wider';
  /** Map only: geohash cells (precision 5 and its precision-4 parent) around the searched location. */
  cell5: string;
  cell4: string;
}

/** The `m` values the search asks for. The destination of a route is compared in cells as large as those of the start. */
function wanted(search: ListingSearch, scope: ListingSearch['scope']): string[] {
  return querySearchValues(search.content, scope === 'nearby' ? 5 : 4);
}

/** Whether a listing belongs to what the search shows. */
export function matchesSearch(record: ListingRecord, search: ListingSearch): boolean {
  if (record.model !== search.model) return false;

  const offered = offerSearchValues(record.content);
  if (!wanted(search, search.scope).some((value) => offered.includes(value))) return false;

  const mode = record.content.interactionMode;

  if (search.mode === 'online') return mode === 'online' || mode === 'both';

  if ((mode !== 'in_person' && mode !== 'both') || !record.location) return false;

  const precision = search.scope === 'nearby' ? 5 : 4;
  const cell = encode(record.location.latitude, record.location.longitude, precision);

  return cell === (search.scope === 'nearby' ? search.cell5 : search.cell4);
}

/** The area a segment covers: the online search is one area, the map search one geohash cell per scope. */
export function areaKey(search: ListingSearch, scope: ListingSearch['scope'] = search.scope): string {
  if (search.mode === 'online') return 'online';
  return scope === 'nearby' ? `g5:${search.cell5}` : `g4:${search.cell4}`;
}

/** The key under which the loaded stretches of time are remembered: every criterion of the search is part of it. */
export function segmentKey(search: ListingSearch, scope: ListingSearch['scope'] = search.scope): string {
  return [search.model, wanted(search, scope).sort().join(','), areaKey(search, scope)].join('|');
}

/** The relay-side filter of one segment. */
export function searchFilter(search: ListingSearch): NostrFilter {
  const m = wanted(search, search.scope);

  if (search.mode === 'online') {
    return buildFilter({ kinds: [LISTING_KIND], tags: { t: [`listing-online-${search.model}`], m } });
  }

  return buildFilter({
    kinds: [LISTING_KIND],
    tags: {
      t: [`listing-${search.model}`],
      g: [search.scope === 'nearby' ? search.cell5 : search.cell4],
      m,
    },
  });
}

/** The category ids a listing/search payload carries — `categoryIds` (multi-select models) or the single `categoryId`. Empty if it carries none. */
export function categoryIdsOf(content: Record<string, any>): string[] {
  if (Array.isArray(content.categoryIds) && content.categoryIds.length) {
    return content.categoryIds.filter(
      (id: unknown): id is string => typeof id === 'string' && id.length > 0,
    );
  }

  if (typeof content.categoryId === 'string' && content.categoryId) {
    return [content.categoryId];
  }

  return [];
}

/** The date of a listing under the name its form gives it ("Departure", "Date & Time"), or null. */
function datedOf(record: ListingRecord): string | null {
  const when = describeLocalTime(record.content.date);
  const model = listingModelOf(record.domain, record.model);
  const label = model && detailsFor(model, 'offer').date?.label;

  return when && label ? `${label} ${when.date} ${when.time} (${when.utc})` : null;
}

function toRow(record: ListingRecord): ListingViewRow {
  return {
    type: 'listing',
    id: record.id,
    title: record.content.title as string,
    category: categoryIdsOf(record.content)
      .map((id) => categoryLabel(record.model, id))
      .join(', '),
    dated: datedOf(record),
    expiresAt: record.expiresAt,
    interactionMode: record.content.interactionMode as InteractionMode,
  };
}

/**
 * Newest first. A gap's bar sits above the first listing published inside
 * or below the gap, i.e. between "loaded" and "not necessarily loaded".
 */
export function buildListingRows(records: ListingRecord[], gaps: Gap[]): ListingViewRow[] {
  const sorted = [...records].sort(
    (a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id),
  );
  const orderedGaps = [...gaps].sort((a, b) => b.hi - a.hi);
  const rows: ListingViewRow[] = [];
  let next = 0;

  for (const gap of orderedGaps) {
    while (next < sorted.length && sorted[next].createdAt > gap.hi) {
      rows.push(toRow(sorted[next++]));
    }

    rows.push({ type: 'gap', key: `${gap.lo}-${gap.hi}`, lo: gap.lo, hi: gap.hi });
  }

  while (next < sorted.length) {
    rows.push(toRow(sorted[next++]));
  }

  return rows;
}
