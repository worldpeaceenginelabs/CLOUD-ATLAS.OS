/**
 * SharedValidationRules.ts — The one definition of what a valid event is.
 * The publish side builds events from these rules and the receive pipeline
 * (ReceiveVerifyApply.ts) judges incoming events by them, so the two cannot
 * drift apart. Pure: no Nostr client, no storage, no clock of its own — the
 * current time is handed in.
 *
 * WHAT IS HERE
 *   1. Kinds, lifetimes and limits.
 *   2. The model policies (which model is LIVE or LISTING, and how long a
 *      listing lives) — moved here from listingPolicy.ts, because the
 *      receiver needs them to judge a listing's expiration.
 *   3. parseEventShape: the structure check of a raw event (RECEIVE).
 *   4. validateEvent: the rule check of a verified event (APPLY), per kind.
 *   5. The expiration rules, usable to build as well as to check.
 *   6. The fixed slots: the only addresses a listing or mission can have.
 *   7. What people type (title, description, links) and the required fields of
 *      a listing and of a mission, used by the forms and by the receiver, and
 *      the combined search tag of a listing.
 *
 * THE LABEL
 * Every event of this app carries ["t", LABEL] (`label` in package.json), and its other `t` values carry the
 * label as a suffix; nostr.ts writes both when it signs. `tValues` gives the values without it, and is the only
 * way `t` is read.
 *
 * VERDICTS
 * A failed check says whether the event's author is to be blacklisted.
 * That is only ever set by validateEvent, which runs on events whose
 * signature has been verified, so the violation can be pinned on the
 * pubkey. parseEventShape runs on unverified input and never blacklists.
 * A time-window violation blacklists only when the caller's clock is
 * trusted (see TimeSync.ts), otherwise the event is just dropped.
 *
 * WHAT COUNTS AS A VIOLATION
 * Only what our own publisher can never produce: a tag we never set, a
 * missing or inconsistent tag, content that is not what the publish form
 * builds, a required field that is empty, an address outside the fixed
 * slots. What the user types is judged by the same rule as in the form
 * (section 8).
 *
 * EXPIRATION: EXACT
 * Every event carries an expiration that is exactly `created_at` plus the
 * lifetime of its kind (listings: from their model's policy). There is no
 * tolerance and no older rule.
 *
 * TIME OF A LISTING'S DATE
 * The date a listing refers to (departure, event) is stored as the local
 * time of the place with its offset to UTC, e.g. 2027-01-15T18:00:00+01:00.
 * That names one exact instant, which is the listing's expiration; nobody
 * has to convert anything to judge it. A value without an offset is a
 * violation.
 */

import {
  LIVE_END_TTL_SECS,
  LIVE_HANDSHAKE_SECS,
  LIVE_POSITION_TTL_SECS,
  LIVE_TTL_SECS,
} from '../live/liveTimings';
import { label } from '../../package.json';
import { encode } from './geohash';
import { categoryIdsOf } from './listingView';
import { MATCH_RELAYS, relayUrlOf } from './relayList';
import {
  detailsFor,
  isInteractionMode,
  isLocationRequired,
  locationFor,
  ANYPAY_OPTIONS,
  DOMAINS,
  RIDE_CARGO_CATEGORIES,
  RIDE_VEHICLES,
  VEHICLE_DETAIL_MAX,
  type ModelConfig,
  type VehicleDetails,
} from '../hexmenu/domains';
import { isPrice, PRICE_CURRENCIES } from '../live/livePrices';
import type { NostrEvent } from '../nostr';

// ═══════════════════════════════════════════════════════════════════════
// 1. Kinds, lifetimes, limits
// ═══════════════════════════════════════════════════════════════════════

/** What marks an event as one of this app's. */
export const LABEL: string = label;
const LABEL_SUFFIX = `-${LABEL}`;

/** Distinct replaceable-event kinds so LIVE claims, LISTINGs and Missions never share a NIP-33 identity space. */
export const LIVE_KIND = 30079;
export const LISTING_KIND = 30078;
export const MISSION_KIND = 30080;
/**
 * The encrypted position of one side of a match: one replaceable event per
 * sender and match (the d tag is `pos-` plus the rider's request id), so the
 * relays only ever keep the latest one.
 */
export const POSITION_KIND = 30081;
/** A relay event: "this relay exists". Its `d` tag is the relay's address. */
export const RELAY_KIND = 30082;
/** A relay event lasts exactly this long. */
export const RELAY_EVENT_TTL_SECS = 24 * 3600;
/** A beacon: "somebody uses the app here", with nothing but the geohash. Every app start replaces the last one. */
export const BEACON_KIND = 30084;
export const BEACON_D_TAG = 'BEACON';
export const BEACON_TTL_SECS = 24 * 3600;
export const BEACON_GEOHASH_PRECISION = 4;

/** The quick replies, by id (the texts belong to the view). Each side has its own set. */
export const LIVE_PILLS = {
  provider: ['on_my_way', 'stuck_in_traffic', 'almost_there', 'i_am_here'],
  requester: ['waiting_here', 'be_there_shortly', 'different_spot'],
} as const;
export const LIVE_PILL_IDS: readonly string[] = [...LIVE_PILLS.provider, ...LIVE_PILLS.requester];

/** Tag value that marks a replaceable event as a tombstone. */
export const DELETION_TAG_VALUE = 'DELETE';

/** Absolute ceiling on listing validity, regardless of model (orchestrator-prompt.md §3.1). */
export const ABSOLUTE_MAX_VALIDITY_DAYS = 14;
/** A mission stays visible this long after its last publish. */
export const MISSION_TTL_DAYS = 30;
/** The AnyPay methods a LIVE claim can name (tag `y`). */
export const LIVE_ANYPAY_IDS: readonly string[] = ANYPAY_OPTIONS.map((o) => o.id);
/** The categories a LIVE claim can name (tag `c`). */
export const LIVE_CATEGORY_IDS: readonly string[] = RIDE_CARGO_CATEGORIES.map((o) => o.id);
export const LIVE_VEHICLE_IDS: readonly string[] = RIDE_VEHICLES.map((o) => o.id);

/** An event more than this far ahead of the (trusted) current time is rejected. */
export const EVENT_MAX_FUTURE_SECS = 900;

/** Geohash precision of the on-site tags: a listing carries the cell and its parent. */
export const LISTING_GEOHASH_PRECISION = 5;
export const MISSION_GEOHASH_PRECISION = 6;

/** How many slots one pubkey has per class, and so the most it can have active at the same time. */
export const LIMITS = { mission: 3, listing: 10 } as const;

// ═══════════════════════════════════════════════════════════════════════
// 2. Model policies
// ═══════════════════════════════════════════════════════════════════════

export type OperatingMode = 'LIVE' | 'LISTING';

export interface LiveModelPolicy {
  mode: 'LIVE';
}

export interface ListingModelPolicy {
  mode: 'LISTING';
  /**
   * Maximum publication lead time in days (see orchestrator-prompt.md
   * §3.1). For models with a `referenceField`, this bounds how far in
   * advance of the reference timestamp a listing may be published. For
   * models without one, this is also the fallback listing lifetime
   * (publish time + this many days).
   */
  maxLeadDays: number;
  /**
   * Name of the field in the payload's parsed detail content (see
   * hexmenu/domains.ts DetailsConfig) that carries this model's natural
   * future reference timestamp (departure, event, project date/time),
   * if it has one. When present and populated, expiration = that
   * timestamp itself (never reference time minus lead time — lead time
   * is only a publish-time gate, see §3.1). When the model has no such
   * field, or the field is present in the schema but the value is
   * absent for this particular listing, expiration falls back to
   * publish time + maxLeadDays.
   */
  referenceField?: string;
}

export type ModelPolicy = LiveModelPolicy | ListingModelPolicy;

/**
 * One entry per model id from hexmenu/domains.ts. Reconstructed from
 * orchestrator-prompt.md §3.1's reference table, mapped onto the actual
 * model ids currently defined in domains.ts.
 *
 * Two known gaps worth flagging (not silently resolved here):
 *  - `food_rescue` has no `date` field in its current domains.ts
 *    DetailsConfig, even though its spec row calls for "actual
 *    expiry date, if present" — it always falls back to publish+1day
 *    until such a field is added.
 *  - `social_time`'s spec row gives a 7–14 day range rather than a
 *    single number; 14 (the permissive/safe end, also the absolute
 *    ceiling) is used here — adjust if a narrower default is wanted.
 *
 * Every change to this table changes what counts as a valid event for
 * everyone running another version of the app.
 */
export const MODEL_POLICIES: Record<string, ModelPolicy> = {
  // move
  vehicle_exchange: { mode: 'LISTING', maxLeadDays: 14 },
  p2p_vehicle_rental: { mode: 'LISTING', maxLeadDays: 14 },
  route_sharing: { mode: 'LISTING', maxLeadDays: 3, referenceField: 'date' },
  ridehailing: { mode: 'LIVE' },

  // goods
  goods_sharing: { mode: 'LISTING', maxLeadDays: 14 },

  // food
  food_production: { mode: 'LISTING', maxLeadDays: 3 },
  meal_sharing: { mode: 'LISTING', maxLeadDays: 3, referenceField: 'date' },
  food_exchange: { mode: 'LISTING', maxLeadDays: 3 },
  food_rescue: { mode: 'LISTING', maxLeadDays: 1 },

  // skills
  freelance_work: { mode: 'LISTING', maxLeadDays: 14 },
  production: { mode: 'LISTING', maxLeadDays: 14 },
  skill_pooling: { mode: 'LISTING', maxLeadDays: 14 },
  helpout: { mode: 'LISTING', maxLeadDays: 14 },

  // stay
  stay_exchange: { mode: 'LISTING', maxLeadDays: 14 },
  stay_pooling: { mode: 'LISTING', maxLeadDays: 14 },

  // social
  social_activity_sharing: { mode: 'LISTING', maxLeadDays: 7, referenceField: 'date' },

  // social_time
  social_time: { mode: 'LISTING', maxLeadDays: 14, referenceField: 'date' },
};

/** The policy of a model, or undefined for an unknown one. */
export function getModelPolicy(model: string): ModelPolicy | undefined {
  return MODEL_POLICIES[model];
}

// ═══════════════════════════════════════════════════════════════════════
// 3. Verdicts and the structure check (RECEIVE)
// ═══════════════════════════════════════════════════════════════════════

export type Verdict<T> =
  | { ok: true; value: T }
  | { ok: false; reason: string; blacklist: boolean; tooLarge?: true };

function pass<T>(value: T): Verdict<T> {
  return { ok: true, value };
}

/** The event is wrong and its (verified) author is to be blacklisted. */
function violation(reason: string): { ok: false; reason: string; blacklist: true } {
  return { ok: false, reason, blacklist: true };
}

/** The event is dropped because of its size; nobody is blamed, and the relay neither (anybody may sign a big event). */
function tooLarge(reason: string): { ok: false; reason: string; blacklist: false; tooLarge: true } {
  return { ok: false, reason, blacklist: false, tooLarge: true };
}

/** The event is dropped; nobody is blamed. */
function drop(reason: string): { ok: false; reason: string; blacklist: false } {
  return { ok: false, reason, blacklist: false };
}

const EVENT_FIELDS = ['content', 'created_at', 'id', 'kind', 'pubkey', 'sig', 'tags'];

export const MAX_CONTENT_CHARS = 65536;
export const MAX_TAGS = 256;
export const MAX_TAG_ITEMS = 8;
export const MAX_TAG_VALUE_CHARS = 1024;

const HEX_64 = /^[0-9a-f]{64}$/;
const HEX_128 = /^[0-9a-f]{128}$/;

/**
 * Checks that a parsed JSON value is a well-formed Nostr event: exactly
 * the seven fields, with the right types, sizes and formats. Says nothing
 * about whether the id or signature is correct (that is VERIFY) or what
 * the event means (that is validateEvent). Never blacklists: the sender
 * of an unverified event is unknown.
 */
export function parseEventShape(value: unknown): Verdict<NostrEvent> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return drop('event is not an object');
  }

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();

  if (keys.length !== EVENT_FIELDS.length || keys.some((k, i) => k !== EVENT_FIELDS[i])) {
    return drop('event does not have exactly the seven event fields');
  }

  if (typeof record.id !== 'string' || !HEX_64.test(record.id)) return drop('id is not 64 lowercase hex characters');
  if (typeof record.pubkey !== 'string' || !HEX_64.test(record.pubkey)) return drop('pubkey is not 64 lowercase hex characters');
  if (typeof record.sig !== 'string' || !HEX_128.test(record.sig)) return drop('sig is not 128 lowercase hex characters');

  if (typeof record.created_at !== 'number' || !Number.isSafeInteger(record.created_at) || record.created_at < 0) {
    return drop('created_at is not a non-negative integer');
  }

  if (typeof record.kind !== 'number' || !Number.isInteger(record.kind) || record.kind < 0 || record.kind > 65535) {
    return drop('kind is not an integer between 0 and 65535');
  }

  if (typeof record.content !== 'string') return drop('content is not a string');
  if (record.content.length > MAX_CONTENT_CHARS) return tooLarge('content is too large');

  if (!Array.isArray(record.tags)) return drop('tags is not an array');
  if (record.tags.length > MAX_TAGS) return tooLarge('too many tags');

  for (const tag of record.tags) {
    if (!Array.isArray(tag) || tag.length < 1) return drop('a tag is not a non-empty array');
    if (tag.length > MAX_TAG_ITEMS) return tooLarge('a tag has too many items');

    for (const item of tag) {
      if (typeof item !== 'string') return drop('a tag item is not a string');
      if (item.length > MAX_TAG_VALUE_CHARS) return tooLarge('a tag item is too long');
    }
  }

  // A fresh object with exactly the seven fields. This drops anything else the
  // input object may carry — nostr-tools, for one, marks the events it signed
  // itself as verified with a hidden property, which must never stand in for a
  // real check of an event that arrives here.
  return pass({
    id: record.id,
    pubkey: record.pubkey,
    created_at: record.created_at,
    kind: record.kind,
    tags: record.tags as string[][],
    content: record.content,
    sig: record.sig,
  } as NostrEvent);
}

// ═══════════════════════════════════════════════════════════════════════
// 4. Tag and content helpers
// ═══════════════════════════════════════════════════════════════════════

function tagValues(event: NostrEvent, name: string): string[] {
  return event.tags.filter((t) => t[0] === name).map((t) => t[1] ?? '');
}

/** True if the event carries the app's label. */
export function hasLabel(event: NostrEvent): boolean {
  return event.tags.some((t) => t[0] === 't' && t[1] === LABEL);
}

/** The `t` values of the event without the label: what our publisher meant to say. */
export function tValues(event: NostrEvent): string[] {
  return event.tags.filter((t) => t[0] === 't' && typeof t[1] === 'string' && t[1].endsWith(LABEL_SUFFIX)).map((t) => t[1].slice(0, -LABEL_SUFFIX.length));
}

/** The only value of tag `name`, or undefined if it is absent, repeated or empty. */
function singleTag(event: NostrEvent, name: string): string | undefined {
  const values = tagValues(event, name);
  return values.length === 1 && values[0] !== '' ? values[0] : undefined;
}

/** True if every tag of the event has one of the `allowed` names. */
function onlyTagNames(event: NostrEvent, allowed: readonly string[]): boolean {
  return event.tags.every((t) => allowed.includes(t[0]));
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonObject(text: string): Record<string, any> | null {
  try {
    const parsed = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// Only "a number" is required of a coordinate, not a range: the geohash tag is
// computed from the very same numbers by the same function on both sides, so
// the tag proves the numbers whatever they are, and a map that hands out a
// longitude of 181 must not get its author blacklisted.
function isLatitude(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function isLongitude(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

interface Coordinate {
  latitude: number;
  longitude: number;
}

function toCoordinate(value: unknown): Coordinate | null {
  if (!isPlainObject(value)) return null;
  return isLatitude(value.latitude) && isLongitude(value.longitude)
    ? { latitude: value.latitude, longitude: value.longitude }
    : null;
}

/** The place a listing is found at: the point, or the start of a route. Mirrors how the publish form reads `location`. */
export function startCoordinateOf(location: unknown): Coordinate | null {
  if (!isPlainObject(location)) return null;
  if (location.geometry === 'point') return toCoordinate(location.point);
  if (location.geometry === 'route') return toCoordinate(location.from);
  return null;
}

/** The NIP-40 expiration of an event as a number, or null if absent, repeated or not a plain integer. */
export function expirationOf(event: NostrEvent): number | null {
  const values = tagValues(event, 'expiration');
  if (values.length !== 1 || !/^\d{1,15}$/.test(values[0])) return null;
  return Number(values[0]);
}

/** True if the event is a tombstone (carries ['t', 'DELETE']). */
export function isTombstone(event: NostrEvent): boolean {
  return tValues(event).includes(DELETION_TAG_VALUE);
}

// ═══════════════════════════════════════════════════════════════════════
// 5. Expiration rules
// ═══════════════════════════════════════════════════════════════════════

/** Exact expiration of a mission event created at `createdAt`. */
export function missionExpiration(createdAt: number): number {
  return createdAt + MISSION_TTL_DAYS * 86400;
}

/** Exact expiration of a tombstone of the given entity kind (listing or mission). */
export function tombstoneExpiration(entityKind: number, createdAt: number): number {
  const days = entityKind === MISSION_KIND ? MISSION_TTL_DAYS : ABSOLUTE_MAX_VALIDITY_DAYS;
  return createdAt + days * 86400;
}

/** Exact expiration of a LIVE claim that is not `matched`. */
export function liveExpiration(createdAt: number): number {
  return createdAt + LIVE_TTL_SECS;
}

export interface ReferenceTimestamp {
  /** Unix seconds. For an unzoned value: the wall-clock time read as if it were UTC. */
  ts: number;
  /** True if the value names one exact instant (a number, or a time with `Z` or an offset). */
  zoned: boolean;
}

const ZONED_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const UNZONED_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;

/**
 * Reads the reference timestamp of a listing (departure, event date).
 * Accepted: a number (unix seconds, or milliseconds above 1e12), an ISO 8601
 * time with `Z` or an offset, or an unzoned ISO 8601 time as the browser's
 * datetime-local field delivers it. Nothing else — `Date.parse` of other
 * strings differs between browsers, and the receiver has to get the same
 * number as the publisher.
 */
export function parseReferenceTimestamp(raw: unknown): ReferenceTimestamp | null {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    return { ts: Math.floor(raw > 1e12 ? raw / 1000 : raw), zoned: true };
  }

  if (typeof raw !== 'string') return null;

  if (ZONED_DATETIME.test(raw)) {
    const ms = Date.parse(raw);
    return Number.isNaN(ms) ? null : { ts: Math.floor(ms / 1000), zoned: true };
  }

  if (UNZONED_DATETIME.test(raw)) {
    const ms = Date.parse(`${raw}Z`);
    return Number.isNaN(ms) ? null : { ts: Math.floor(ms / 1000), zoned: false };
  }

  return null;
}

/** The offset of an IANA time zone to UTC at one instant, in seconds. Null for an unknown zone. */
function zoneOffsetSecs(instantMs: number, timeZone: string): number | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(new Date(instantMs));

    const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
    const wall = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
    const secs = Math.round((wall - Math.floor(instantMs / 1000) * 1000) / 1000);

    return Number.isFinite(secs) ? secs : null;
  } catch {
    return null;
  }
}

function formatOffset(secs: number): string {
  const sign = secs < 0 ? '-' : '+';
  const abs = Math.abs(secs);
  const hh = String(Math.floor(abs / 3600)).padStart(2, '0');
  const mm = String(Math.floor((abs % 3600) / 60)).padStart(2, '0');
  return `${sign}${hh}:${mm}`;
}

/** The IANA time zones the browser knows, for the publish form's dropdown. */
export function supportedTimeZones(): string[] {
  try {
    const list = (Intl as any).supportedValuesOf?.('timeZone') as string[] | undefined;
    if (list && list.length > 0) return list;
  } catch {
    // Older browser: fall through.
  }

  return ['UTC'];
}

/** The time zone of this device, or UTC if the browser does not say. */
export function deviceTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/**
 * Turns the value of a datetime-local field, read as the wall-clock time of
 * the IANA zone `timeZone`, into an ISO time with that zone's offset, e.g.
 * `2027-01-15T18:00` in Europe/Berlin → `2027-01-15T18:00:00+01:00`. The
 * publisher stores this, so that every receiver gets the same instant
 * without converting anything.
 *
 * Null if the zone is unknown, or the wall-clock time does not exist in it
 * (the hour skipped when the clocks go forward). A wall-clock time that
 * occurs twice (when the clocks go back) is taken as its first occurrence.
 */
export function zonedFromLocalDateTime(value: string, timeZone: string): string | null {
  if (!UNZONED_DATETIME.test(value)) return null;

  const withSeconds = value.length === 16 ? `${value}:00` : value;
  const wallMs = Date.parse(`${withSeconds.slice(0, 19)}Z`);
  if (Number.isNaN(wallMs)) return null;

  const DAY = 86_400_000;
  const around = [zoneOffsetSecs(wallMs - DAY, timeZone), zoneOffsetSecs(wallMs + DAY, timeZone)];
  if (around.some((o) => o === null)) return null;

  const candidates = [...new Set(around as number[])].filter((offset) => zoneOffsetSecs(wallMs - offset * 1000, timeZone) === offset);

  if (candidates.length === 0) return null;

  const offset = Math.max(...candidates);
  if (offset % 60 !== 0) return null;

  return `${withSeconds.slice(0, 19)}${formatOffset(offset)}`;
}

/**
 * How a listing's date is shown to the person reading it: the time of the
 * place, with its offset — `{ date: '2027-01-15', time: '18:00', utc: 'UTC+1' }`.
 * Null if the value is not a time with an offset.
 */
export function describeLocalTime(raw: unknown): { date: string; time: string; utc: string } | null {
  if (typeof raw !== 'string') return null;

  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.exec(raw);
  if (!match) return null;

  const [, date, time, zone] = match;
  if (zone === 'Z') return { date, time, utc: 'UTC' };

  const [hh, mm] = zone.slice(1).split(':').map(Number);
  const sign = zone[0] === '-' ? '-' : '+';
  const utc = `UTC${sign}${hh}${mm ? `:${String(mm).padStart(2, '0')}` : ''}`;

  return { date, time, utc: hh === 0 && mm === 0 ? 'UTC' : utc };
}

export type ListingExpirationResult =
  | { ok: true; expiresAt: number }
  | { ok: false; error: 'reference_in_past' | 'reference_too_far' | 'reference_not_zoned' };

/**
 * The exact expiration of a listing published at `createdAt` under
 * `policy`, from its content. Used by the publisher to set the tag and
 * by the receiver to check it. A reference date must be a zoned value.
 */
export function listingExpiration(
  policy: ListingModelPolicy,
  content: Record<string, any>,
  createdAt: number,
): ListingExpirationResult {
  const ceiling = createdAt + ABSOLUTE_MAX_VALIDITY_DAYS * 86400;
  const lead = policy.maxLeadDays * 86400;
  const reference = policy.referenceField ? parseReferenceTimestamp(content[policy.referenceField]) : null;

  if (reference) {
    if (!reference.zoned) return { ok: false, error: 'reference_not_zoned' };
    if (reference.ts <= createdAt) return { ok: false, error: 'reference_in_past' };
    if (reference.ts - createdAt > lead) return { ok: false, error: 'reference_too_far' };
    return { ok: true, expiresAt: Math.min(reference.ts, ceiling) };
  }

  return { ok: true, expiresAt: Math.min(createdAt + lead, ceiling) };
}

/** Judges the expiration tag of an event whose kind has one fixed lifetime: exactly `expected`. */
function checkFixedExpiration(event: NostrEvent, expected: number): Verdict<number> {
  const expiresAt = expirationOf(event);

  if (expiresAt === null) return violation('expiration tag is missing or malformed');
  if (expiresAt !== expected) return violation('expiration is not created_at plus the lifetime of this kind');

  return pass(expiresAt);
}

function checkListingExpiration(event: NostrEvent, policy: ListingModelPolicy, content: Record<string, any>): Verdict<number> {
  const expiresAt = expirationOf(event);

  if (expiresAt === null) return violation('expiration tag is missing or malformed');

  const expected = listingExpiration(policy, content, event.created_at);

  if (expected.ok === false) return violation(`reference date rejected: ${expected.error}`);
  if (expected.expiresAt !== expiresAt) return violation('expiration does not match the listing policy');

  return pass(expiresAt);
}

// ═══════════════════════════════════════════════════════════════════════
// 6. Rule check of a verified event (APPLY)
// ═══════════════════════════════════════════════════════════════════════

export interface RuleContext {
  /** Current unix seconds, validated by TimeSync (`getNow()`). */
  nowSecs: number;
}

export interface ValidatedListing {
  type: 'listing';
  dTag: string;
  expiresAt: number;
  domain: string;
  model: string;
  content: Record<string, any>;
}

export interface ValidatedMission {
  type: 'mission';
  dTag: string;
  expiresAt: number;
  content: Record<string, any>;
}

export interface ValidatedTombstone {
  type: 'tombstone';
  /** The kind of the entity it retires (listing or mission). */
  targetKind: number;
  dTag: string;
  expiresAt: number;
}

export interface ValidatedLive {
  type: 'live';
  dTag: string;
  expiresAt: number;
  content: Record<string, any>;
}

export interface ValidatedPosition {
  type: 'position';
  recipient: string;
  /** The rider's request id this position is about. */
  matchId: string;
  expiresAt: number;
}

export type Validated =
  | ValidatedListing
  | ValidatedMission
  | ValidatedTombstone
  | ValidatedLive
  | ValidatedPosition
  | ValidatedRelay
  | ValidatedBeacon;

export interface ValidatedBeacon {
  type: 'beacon';
  geohash: string;
}

export interface ValidatedRelay {
  type: 'relay';
  url: string;
}

/** True for the kinds the pipeline handles. */
export function isKnownKind(kind: number): boolean {
  return kind === LISTING_KIND || kind === MISSION_KIND || kind === LIVE_KIND || kind === POSITION_KIND || kind === RELAY_KIND || kind === BEACON_KIND;
}

/**
 * Judges a verified event by the rules of its kind. A blacklist verdict
 * means the author produced something our publisher never does.
 */
export function validateEvent(event: NostrEvent, ctx: RuleContext): Verdict<Validated> {
  // A faulty beacon never blocks its author.
  if (event.kind !== BEACON_KIND && event.created_at > ctx.nowSecs + EVENT_MAX_FUTURE_SECS) {
    return violation('created_at is too far in the future');
  }

  switch (event.kind) {
    case LISTING_KIND:
      return isTombstone(event) ? validateTombstone(event) : validateListing(event);
    case MISSION_KIND:
      return isTombstone(event) ? validateTombstone(event) : validateMission(event);
    case LIVE_KIND:
      return validateLive(event, ctx);
    case POSITION_KIND:
      return validatePosition(event, ctx);
    case RELAY_KIND:
      return validateRelayEvent(event, ctx);
    case BEACON_KIND:
      return validateBeacon(event, ctx);
    default:
      return drop('unknown kind');
  }
}

function validateTombstone(event: NostrEvent): Verdict<Validated> {
  if (!onlyTagNames(event, ['d', 't', 'expiration'])) return violation('tombstone carries a tag it never has');

  const dTag = singleTag(event, 'd');
  if (!dTag) return violation('tombstone has no single d tag');
  if (!isSlot(event.kind === MISSION_KIND ? 'mission' : 'listing', dTag)) return violation('tombstone d tag is not a slot');

  const marks = tValues(event);
  if (marks.length !== 1 || marks[0] !== DELETION_TAG_VALUE) return violation('tombstone t tag is not exactly DELETE');

  if (event.content !== '') return violation('tombstone content is not empty');

  const expiration = checkFixedExpiration(event, tombstoneExpiration(event.kind, event.created_at));
  if (expiration.ok === false) return expiration;

  return pass({ type: 'tombstone', targetKind: event.kind, dTag, expiresAt: expiration.value });
}

function validateListing(event: NostrEvent): Verdict<Validated> {
  if (!onlyTagNames(event, ['d', 'domain', 'model', 'expiration', 'm', 't', 'g'])) {
    return violation('listing carries a tag it never has');
  }

  const dTag = singleTag(event, 'd');
  const domain = singleTag(event, 'domain');
  const model = singleTag(event, 'model');

  if (!dTag) return violation('listing has no single d tag');
  if (!isSlot('listing', dTag)) return violation('listing d tag is not a slot');
  if (!domain) return violation('listing has no single domain tag');
  if (!model) return violation('listing has no single model tag');

  const policy = getModelPolicy(model);
  const config = listingModelOf(domain, model);
  if (!policy || policy.mode !== 'LISTING' || !config) return violation('listing model is unknown or not a listing model');

  const content = parseJsonObject(event.content);
  if (!content) return violation('listing content is not a JSON object');

  const interactionMode = content.interactionMode;
  if (!isInteractionMode(interactionMode)) return violation('listing has no valid interactionMode');

  if (!isUid(content.uid)) return violation('listing has no valid uid');

  const missing = missingFields(config, 'offer', content, content.location, content.anypay);
  if (missing.length > 0) return violation(`listing field missing or not accepted: ${missing.join(', ')}`);

  const onSite = interactionMode !== 'online';
  const online = interactionMode !== 'in_person';

  const expectedT: string[] = [];
  if (onSite) expectedT.push(`listing-${model}`);
  if (online) expectedT.push(`listing-online-${model}`);
  if (!sameList(tValues(event), expectedT)) return violation('listing t tags do not match its interactionMode');

  const expectedG: string[] = [];

  if (onSite) {
    const start = startCoordinateOf(content.location);
    if (!start) return violation('an on-site listing has no location');

    const cell = encode(start.latitude, start.longitude, LISTING_GEOHASH_PRECISION);
    expectedG.push(cell, cell.slice(0, LISTING_GEOHASH_PRECISION - 1));
  }

  if (!sameList(tagValues(event, 'g'), expectedG)) return violation('listing g tags do not match its location');
  if (!tagsMatchContent(event, 'm', offerSearchValues(content))) return violation('listing m tags do not match its search fields');

  const expiration = checkListingExpiration(event, policy, content);
  if (expiration.ok === false) return expiration;

  return pass({ type: 'listing', dTag, expiresAt: expiration.value, domain, model, content });
}

function validateMission(event: NostrEvent): Verdict<Validated> {
  if (!onlyTagNames(event, ['d', 't', 'expiration', 'g'])) return violation('mission carries a tag it never has');

  const dTag = singleTag(event, 'd');
  if (!dTag) return violation('mission has no single d tag');
  if (!isSlot('mission', dTag)) return violation('mission d tag is not a slot');

  const marks = tValues(event);
  if (marks.length !== 1 || marks[0] !== 'mission') return violation('mission t tag is not exactly "mission"');

  const content = parseJsonObject(event.content);
  if (!content) return violation('mission content is not a JSON object');

  if (!isUid(content.uid)) return violation('mission has no valid uid');
  const missing = missingMissionFields(content);
  if (missing.length > 0) return violation(`mission field missing or not accepted: ${missing.join(', ')}`);

  if (!isPlainObject(content.lanes)) return violation('mission lanes is not an object');
  if (Object.values(content.lanes).some((v) => typeof v !== 'string')) return violation('a mission lane is not a string');

  const location = content.location;
  if (!isPlainObject(location)) return violation('mission has no location');

  const expectedG: string[] = [];

  if (location.kind === 'point') {
    const point = toCoordinate(location);
    if (!point) return violation('mission point location has no valid coordinates');
    expectedG.push(encode(point.latitude, point.longitude, MISSION_GEOHASH_PRECISION));
  } else if (location.kind === 'area') {
    const box = ['west', 'south', 'east', 'north'].every((k) => typeof location[k] === 'number' && Number.isFinite(location[k]));
    if (!box) return violation('mission area location has no valid bounds');
    // The globe cannot draw an area upside down: it stops drawing altogether.
    if ((location.south as number) > (location.north as number)) return violation('mission area location has its south above its north');
  } else {
    return violation('mission location is neither a point nor an area');
  }

  if (!sameList(tagValues(event, 'g'), expectedG)) return violation('mission g tag does not match its location');

  const expiration = checkFixedExpiration(event, missionExpiration(event.created_at));
  if (expiration.ok === false) return expiration;

  return pass({ type: 'mission', dTag, expiresAt: expiration.value, content });
}

const GEOHASH = /^[0-9bcdefghjkmnpqrstuvwxyz]{1,12}$/;
const LIVE_T_TAG = /^(need|offer)-(.+)$/;

/**
 * The values of a LIVE claim's `m` tags: every combination of one of its categories, one of its AnyPay methods and
 * its vehicle ("person:money:car"). One tag for all, because relays commonly allow only 3 tag filters per
 * request (`t`, `g`, `m`). Asking for one's own combinations finds exactly those with a common category AND a common
 * method AND the same vehicle.
 */
export function liveMatchValues(categories: readonly string[], anypay: readonly string[], vehicle: string): string[] {
  return categories.flatMap((c) => anypay.map((p) => `${c}:${p}:${vehicle}`));
}

/** The tags with this name, as a set that must equal `expected` (at least one, no doubles). */
function tagsMatchContent(event: NostrEvent, name: string, expected: readonly string[]): boolean {
  if (expected.length === 0) return false;
  const values = event.tags.filter((t) => t[0] === name).map((t) => t[1]);
  if (values.length !== expected.length || new Set(values).size !== values.length) return false;
  return values.every((v) => expected.includes(v));
}

/** Only known ids, at least one, no doubles. */
function knownIds(ids: unknown, known: readonly string[]): ids is string[] {
  return Array.isArray(ids) && ids.length > 0 && new Set(ids).size === ids.length && ids.every((id) => known.includes(id));
}

function validateLive(event: NostrEvent, ctx: RuleContext): Verdict<Validated> {
  if (!onlyTagNames(event, ['d', 't', 'g', 'm', 'p', 'expiration'])) return violation('LIVE claim carries a tag it never has');

  const dTag = singleTag(event, 'd');
  if (!dTag) return violation('LIVE claim has no single d tag');

  const marks = tValues(event);
  const counter = marks.length === 1 ? marks[0] : undefined;
  const match = counter ? LIVE_T_TAG.exec(counter) : null;
  if (!match) return violation('LIVE claim t tag is not need-<model> or offer-<model>');

  const policy = MODEL_POLICIES[match[2]];
  if (!policy || policy.mode !== 'LIVE') return violation('LIVE claim model is unknown or not a LIVE model');

  const cell = singleTag(event, 'g');
  if (!cell || !GEOHASH.test(cell)) return violation('LIVE claim g tag is not a geohash');

  const content = parseJsonObject(event.content);
  if (!content) return violation('LIVE claim content is not a JSON object');

  const categories = categoryIdsOf(content);
  if (!knownIds(categories, LIVE_CATEGORY_IDS)) return violation('LIVE claim has no known category');
  if (!knownIds(content.anypay, LIVE_ANYPAY_IDS)) return violation('LIVE claim has no known AnyPay method');
  if (!LIVE_VEHICLE_IDS.includes(content.vehicle)) return violation('LIVE claim has no known vehicle');
  if (!tagsMatchContent(event, 'm', liveMatchValues(categories, content.anypay, content.vehicle))) {
    return violation('LIVE claim m tags do not name its categories, AnyPay methods and vehicle');
  }

  // A request that is paid in money names its price; no other claim has one.
  if (match[1] === 'need' && content.anypay.includes('money')) {
    if (!isPrice(content.price) || !PRICE_CURRENCIES.has(content.currency)) return violation('a request paid in money has no price in a known currency');
  } else if (content.price !== undefined || content.currency !== undefined) {
    return violation('only a request paid in money carries a price');
  }

  // A driver's claim names the searches he has declined.
  if (content.declines !== undefined) {
    const named = Array.isArray(content.declines) && content.declines.every((id: unknown) => typeof id === 'string' && id !== '');
    if (match[1] !== 'offer' || !named) return violation('only an offer names declined searches, as a list of ids');
  }

  // A driver's claim that accepts a rider names him (p tag), and carries what only he may read (`accept`, encrypted).
  if (content.accept !== undefined || event.tags.some((t) => t[0] === 'p')) {
    if (match[1] !== 'offer' || content.status !== 'searching' || typeof content.accept !== 'string' || content.accept === '') {
      return violation('only a searching offer carries an accept, together with its p tag');
    }
    const rider = singleTag(event, 'p');
    if (!rider || !HEX_64.test(rider)) return violation('an accept has no single p tag with a pubkey');
  }

  let expiresAt: number;
  if (content.status === 'matched') {
    // Lives until the end of the handshake window, which began with the accept.
    const stated = expirationOf(event);
    if (stated === null) return violation('expiration tag is missing or malformed');
    if (stated <= event.created_at || stated > event.created_at + LIVE_HANDSHAKE_SECS) {
      return violation('a matched claim lives at most until the end of the handshake');
    }
    expiresAt = stated;
  } else {
    const expiration = checkFixedExpiration(event, liveExpiration(event.created_at));
    if (expiration.ok === false) return expiration;
    expiresAt = expiration.value;
  }

  if (expiresAt < ctx.nowSecs) return drop('LIVE claim is already expired');

  return pass({ type: 'live', dTag, expiresAt, content });
}

function validatePosition(event: NostrEvent, ctx: RuleContext): Verdict<Validated> {
  if (!onlyTagNames(event, ['p', 'd', 't', 'expiration'])) return violation('position carries a tag it never has');

  const recipient = singleTag(event, 'p');
  if (!recipient || !HEX_64.test(recipient)) return violation('position has no single p tag with a pubkey');

  const dTag = singleTag(event, 'd');
  if (!dTag || !dTag.startsWith('pos-') || dTag.length < 5) return violation('position d tag is not pos- plus a request id');

  if (event.content === '') return violation('position content is empty');

  // A position lives briefly; the one that ends a match lives long. Which one this is says its content (checked after decrypting).
  const end = expirationOf(event) === event.created_at + LIVE_END_TTL_SECS;
  const expiration = checkFixedExpiration(event, event.created_at + (end ? LIVE_END_TTL_SECS : LIVE_POSITION_TTL_SECS));
  if (expiration.ok === false) return expiration;

  if (expiration.value < ctx.nowSecs) return drop('position is already expired');

  return pass({ type: 'position', recipient, matchId: dTag.slice(4), expiresAt: expiration.value });
}

/** Exactly one public wss:// address, which is also the `d` tag, and the fixed lifetime. Nothing else. */
function validateRelayEvent(event: NostrEvent, ctx: RuleContext): Verdict<Validated> {
  if (!onlyTagNames(event, ['d', 't', 'expiration'])) return violation('relay event carries a tag it never has');

  const url = singleTag(event, 'd');
  if (!url || relayUrlOf(url) !== url) return violation('relay event d tag is not one public wss address');

  if (event.content !== '') return violation('relay event content is not empty');

  const expiration = checkFixedExpiration(event, event.created_at + RELAY_EVENT_TTL_SECS);
  if (expiration.ok === false) return expiration;

  if (expiration.value < ctx.nowSecs) return drop('relay event is already expired');

  return pass({ type: 'relay', url });
}

/** A place, 4 characters, for 24 hours. A faulty one is only dropped. */
function validateBeacon(event: NostrEvent, ctx: RuleContext): Verdict<Validated> {
  if (event.created_at > ctx.nowSecs + EVENT_MAX_FUTURE_SECS) return drop('created_at is too far in the future');
  if (!onlyTagNames(event, ['d', 'g', 't', 'expiration'])) return drop('beacon carries a tag it never has');
  if (singleTag(event, 'd') !== BEACON_D_TAG) return drop('beacon d tag is not BEACON');
  if (tValues(event).length !== 0) return drop('beacon carries a t value');

  const geohash = singleTag(event, 'g');
  if (!geohash || geohash.length !== BEACON_GEOHASH_PRECISION || !GEOHASH.test(geohash)) return drop('beacon g tag is not a geohash of 4 characters');

  if (event.content !== '') return drop('beacon content is not empty');

  const expiresAt = event.created_at + BEACON_TTL_SECS;
  if (expirationOf(event) !== expiresAt) return drop('beacon expiration is not 24 hours');
  if (expiresAt < ctx.nowSecs) return drop('beacon is already expired');

  return pass({ type: 'beacon', geohash });
}

/** What a position event says once decrypted. */
export interface LivePositionMessage {
  /** The sender's own position, if he has one. */
  pos: { lat: number; lon: number } | null;
  /** His latest quick reply. The event is replaceable, so it is repeated until the other side has it. */
  pill?: { id: string; seq: number };
  /** The highest quick-reply number he has seen from the other side. */
  ack?: number;
  /** The sender has ended the match: he cancelled it, the ride is done, or (rider only) the handshake never stood on his side. */
  end?: 'cancel' | 'done' | 'failed';
  /** Driver only: how his vehicle is recognised. In every position, because the event is replaceable. */
  vehicle?: VehicleDetails;
}

export function validatePositionPlaintext(plaintext: string): Verdict<LivePositionMessage> {
  const body = parseJsonObject(plaintext);
  if (!body) return violation('position content is not a JSON object');

  const out: LivePositionMessage = { pos: null };

  if (body.pos !== undefined && body.pos !== null) {
    const p = body.pos as any;
    if (!p || typeof p.lat !== 'number' || typeof p.lon !== 'number' || !(p.lat >= -90 && p.lat <= 90) || !(p.lon >= -180 && p.lon <= 180)) {
      return violation('position is not a coordinate');
    }
    out.pos = { lat: p.lat, lon: p.lon };
  }

  if (body.pill !== undefined) {
    const q = body.pill as any;
    if (!q || typeof q.id !== 'string' || !LIVE_PILL_IDS.includes(q.id) || !Number.isInteger(q.seq) || q.seq < 1) {
      return violation('quick reply is not a known one');
    }
    out.pill = { id: q.id, seq: q.seq };
  }

  if (body.ack !== undefined) {
    if (!Number.isInteger(body.ack) || (body.ack as number) < 0) return violation('ack is not a number');
    out.ack = body.ack as number;
  }

  if (body.end !== undefined) {
    if (body.end !== 'cancel' && body.end !== 'done' && body.end !== 'failed') return violation('end is not cancel, done or failed');
    out.end = body.end;
  }

  if (body.vehicle !== undefined) {
    const v = body.vehicle as any;
    const fits = (field: keyof VehicleDetails) => typeof v?.[field] === 'string' && v[field].length <= VEHICLE_DETAIL_MAX[field];
    if (!fits('plate') || !v.plate.trim() || !fits('color')) return violation('vehicle is not plate and color');
    out.vehicle = { plate: v.plate, color: v.color };
  }

  return pass(out);
}

/** What the encrypted `accept` of a driver's claim says. The claim's d tag names the offer. */
export interface LiveAccept {
  /** The d tag of the rider's claim the driver accepts. */
  requestId: string;
  /** When the driver accepted: the handshake window counts from here, not from the renewed claim. */
  since: number;
  /** The relays of the match, chosen by the driver: positions and the end of the ride go over them only. */
  relays: string[];
}

export function validateAcceptPlaintext(plaintext: string): Verdict<LiveAccept> {
  const body = parseJsonObject(plaintext);

  if (!body || typeof body.requestId !== 'string') return violation('accept does not name the request');
  if (!Number.isInteger(body.since)) return violation('accept has no time');

  const relays = body.relays;
  if (
    !Array.isArray(relays) ||
    relays.length < 1 ||
    relays.length > MATCH_RELAYS ||
    new Set(relays).size !== relays.length ||
    relays.some((r) => typeof r !== 'string' || relayUrlOf(r) !== r)
  ) {
    return violation('accept does not name the relays of the match');
  }

  return pass({ requestId: body.requestId, since: body.since as number, relays: relays as string[] });
}

// ═══════════════════════════════════════════════════════════════════════
// 7. Fixed slots
// ═══════════════════════════════════════════════════════════════════════

/** What a person has slots for. */
export type EntityClass = keyof typeof LIMITS;

/** The `d` tags one pubkey has for this class: listing-0 … listing-9, mission-0 … mission-2. */
export function slotIds(entityClass: EntityClass): string[] {
  return Array.from({ length: LIMITS[entityClass] }, (_, i) => `${entityClass}-${i}`);
}

export function isSlot(entityClass: EntityClass, dTag: string): boolean {
  return slotIds(entityClass).includes(dTag);
}

/** The first slot that nothing occupies, or null. */
export function freeSlot(entityClass: EntityClass, occupied: ReadonlySet<string>): string | null {
  return slotIds(entityClass).find((dTag) => !occupied.has(dTag)) ?? null;
}

const UID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The random number of one entry (`content.uid`). A slot is used again after a delete; the uid says whether what is
 * on it now is still the entry someone was looking at or linked to. An edit keeps it.
 */
export function isUid(value: unknown): value is string {
  return typeof value === 'string' && UID.test(value);
}

// ═══════════════════════════════════════════════════════════════════════
// 8. What people type, and the required fields
// ═══════════════════════════════════════════════════════════════════════

export type TypedField = 'title' | 'description' | 'link';

const TYPED_MAX: Record<TypedField, number> = { title: 100, description: 2000, link: 500 };

// Control characters and the ones that turn the reading direction around. A title or a link is one line; a
// description may also hold line breaks and tabs.
const HIDDEN_IN_LINE = /[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/;
const HIDDEN_IN_TEXT = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;

/** A full link: https, a host, no spaces. */
const FULL_LINK = /^https:\/\/[^\s/?#]+\S*$/i;

/**
 * The links within a text: in `text.split(LINK_IN_TEXT)` every second part is one. Punctuation behind a link does not
 * belong to it; a pair of brackets inside it does (as in Wikipedia's addresses).
 */
export const LINK_IN_TEXT = /(https:\/\/(?=[^\s/?#])(?:\([^\s()]*\)|[^\s()])*(?:\([^\s()]*\)|[^\s().,;:!?\]}'"]))/i;

/**
 * Why what was typed is not accepted, in the words the form shows; null if it is fine, or if there is nothing there
 * (an empty required field is the business of missingFields). Spaces at both ends do not count.
 */
export function fieldProblem(field: TypedField, value: unknown): string | null {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return null;
  if ([...text].length > TYPED_MAX[field]) return `Too long (max. ${TYPED_MAX[field]} characters)`;
  if ((field === 'description' ? HIDDEN_IN_TEXT : HIDDEN_IN_LINE).test(text)) return 'Contains invisible characters';
  if (field === 'link' && !FULL_LINK.test(text)) return 'Enter a full link starting with https://';
  return null;
}

export type FormField = 'title' | 'description' | 'contact' | 'category' | 'vehicle' | 'plate' | 'price' | 'date' | 'anypay' | 'location';

export type MissionField = 'title' | 'description' | 'brainstorming' | 'lane' | 'location';

function filled(value: unknown): boolean {
  return typeof value === 'string' && value.trim() !== '';
}

/** A typed field that is there and passes its rule. */
function accepted(field: TypedField, value: unknown): boolean {
  return filled(value) && !fieldProblem(field, value);
}

/** The listing model behind the `domain` and `model` of a listing. */
export function listingModelOf(domain: string, model: string): ModelConfig | undefined {
  return DOMAINS.find((d) => d.id === domain)?.models.find((m) => !m.internalOnly && m.id === model);
}

/**
 * The required fields of this form that are still empty or not accepted. Everything the form of a model shows is required, with one
 * exception: a search can leave the date open. The forms of HexMenu and the receiver of a listing both ask here.
 * `values` are the detail fields (the content of a listing), `location` and `anypay` what was chosen for the two
 * other steps.
 */
export function missingFields(
  model: ModelConfig,
  action: 'offer' | 'search' | null,
  values: Record<string, any>,
  location: unknown,
  anypay: unknown,
): FormField[] {
  const schema = detailsFor(model, action);
  const missing: FormField[] = [];

  if (schema.title && !accepted('title', values.title)) missing.push('title');
  if (schema.description && !accepted('description', values.description)) missing.push('description');
  if (schema.contact && !accepted('link', values.contact)) missing.push('contact');

  if (schema.category) {
    const chosen = schema.category.multi ? values.categoryIds : [values.categoryId];
    if (!Array.isArray(chosen) || chosen.length === 0 || !chosen.every(filled)) missing.push('category');
  }

  if (schema.vehicle && !filled(values.vehicle)) missing.push('vehicle');
  if (schema.vehicle?.identify && !filled(values.plate)) missing.push('plate');
  if (schema.price && Array.isArray(anypay) && anypay.includes('money') && !(isPrice(values.price) && filled(values.currency))) missing.push('price');
  if (schema.date && action === 'offer' && !filled(values.date)) missing.push('date');

  if (model.anypay.length > 0 && !(Array.isArray(anypay) && anypay.length > 0 && anypay.every((id) => model.anypay.includes(id)))) {
    missing.push('anypay');
  }

  if (isLocationRequired(schema, values)) {
    const geometry = locationFor(model, action).geometry;
    const chosen = isPlainObject(location) && location.geometry === geometry ? location : null;
    const complete = chosen && (geometry === 'point' ? toCoordinate(chosen.point) : toCoordinate(chosen.from) && toCoordinate(chosen.to));
    if (!complete) missing.push('location');
  }

  return missing;
}

/** The fields of a mission that are still empty or not accepted. New mission, edit and receiver ask here. */
export function missingMissionFields(mission: {
  title?: unknown;
  description?: unknown;
  lanes?: unknown;
  location?: unknown;
}): MissionField[] {
  const missing: MissionField[] = [];

  const lanes: Record<string, unknown> = isPlainObject(mission.lanes) ? mission.lanes : {};

  if (!accepted('title', mission.title)) missing.push('title');
  if (!accepted('description', mission.description)) missing.push('description');
  if (!accepted('link', lanes.brainstorming)) missing.push('brainstorming');
  if (Object.values(lanes).some((link) => fieldProblem('link', link) !== null)) missing.push('lane');
  if (!isPlainObject(mission.location)) missing.push('location');

  return missing;
}

// ═══════════════════════════════════════════════════════════════════════
// 9. The combined search tag of a listing
// ═══════════════════════════════════════════════════════════════════════
//
// One `m` tag for category, AnyPay method, destination and day, because relays commonly allow only 3 tag filters per
// request (`t`, `g`, `m`). An offer carries every combination it can be found by; a search asks for the combinations
// it accepts. They match if one value is the same, at the relay and on this device.

/** The day part of a value whose search left the date open. */
const ANY_DAY = '*';

function searchCombinations(categories: readonly string[], anypay: unknown, destinations: string[], days: string[]): string[] {
  const methods = Array.isArray(anypay) && anypay.length > 0 ? (anypay as string[]) : [''];

  return categories.flatMap((c) =>
    methods.flatMap((p) => destinations.flatMap((dest) => days.map((day) => `${c}:${p}:${dest}:${day}`))),
  );
}

/** Both ends of a route location, or null. */
export function routeOf(location: unknown): { from: Coordinate; to: Coordinate } | null {
  if (!isPlainObject(location) || location.geometry !== 'route') return null;
  const from = toCoordinate(location.from);
  const to = toCoordinate(location.to);
  return from && to ? { from, to } : null;
}

/** The destination of a route, or null. */
function destinationOf(location: unknown): Coordinate | null {
  return isPlainObject(location) && location.geometry === 'route' ? toCoordinate(location.to) : null;
}

/** The `m` tag values of an offered listing. A route is found by its destination cell of 5 × 5 km and of 40 × 20 km. */
export function offerSearchValues(content: Record<string, any>): string[] {
  const to = destinationOf(content.location);
  const destinations = to
    ? [LISTING_GEOHASH_PRECISION, LISTING_GEOHASH_PRECISION - 1].map((p) => encode(to.latitude, to.longitude, p))
    : [''];
  // The day of the place, as written in the date.
  const days = filled(content.date) ? [String(content.date).slice(0, 10), ANY_DAY] : [ANY_DAY];

  return searchCombinations(categoryIdsOf(content), content.anypay, destinations, days);
}

/** The `m` values a search asks for. `precision`: the size of the destination cell, the same as of the start cell. */
export function querySearchValues(search: Record<string, any>, precision: number): string[] {
  const to = destinationOf(search.location);
  const destinations = [to ? encode(to.latitude, to.longitude, precision) : ''];
  const days = [filled(search.day) ? String(search.day) : ANY_DAY];

  return searchCombinations(categoryIdsOf(search), search.anypay, destinations, days);
}
