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
 *   6. activeEntityCounts / limitViolation: the rate-limit counting.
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
 * builds. Details of the content that the user types (title, texts) are
 * not judged.
 *
 * EXPIRATION: EXACT, AFTER A CUT-OVER
 * New events carry an expiration that is exactly `created_at` plus the
 * lifetime of their kind (listings: from their model's policy). Events
 * published before the exact rule existed were built with `Date.now()`
 * instead of `created_at`, so theirs differ by some seconds. They are
 * judged by the old rule (expiration present, not beyond the maximum)
 * until EXACT_EXPIRATION_FROM, a unix timestamp: the day the new publisher
 * has reached its users. From then on every event is held to the exact rule.
 */

import { encode } from './geohash';
import { categoryIdsOf } from './listingView';
import { isInteractionMode } from '../hexmenu/domains';
import type { NostrEvent } from '../nostr';

// ═══════════════════════════════════════════════════════════════════════
// 1. Kinds, lifetimes, limits
// ═══════════════════════════════════════════════════════════════════════

/** Distinct replaceable-event kinds so LIVE claims, LISTINGs and Missions never share a NIP-33 identity space. */
export const LIVE_KIND = 30079;
export const LISTING_KIND = 30078;
export const MISSION_KIND = 30080;
/** NIP-44 encrypted direct messages (the LIVE accept message). */
export const ENCRYPTED_KIND = 14;

/** Tag value that marks a replaceable event as a tombstone. */
export const DELETION_TAG_VALUE = 'DELETE';

/** Absolute ceiling on listing validity, regardless of model (orchestrator-prompt.md §3.1). */
export const ABSOLUTE_MAX_VALIDITY_DAYS = 14;
/** A mission stays visible this long after its last publish. */
export const MISSION_TTL_DAYS = 30;
/** Short LIVE claim lifetime — renewed by heartbeat well before it elapses. */
export const LIVE_TTL_SECS = 75;

/** An event more than this far ahead of the (trusted) current time is rejected. */
export const EVENT_MAX_FUTURE_SECS = 900;

/** Geohash precision of the on-site tags: a listing carries the cell and its parent. */
export const LISTING_GEOHASH_PRECISION = 5;
export const MISSION_GEOHASH_PRECISION = 6;

/** Most entities one pubkey may have active at the same time. */
export const LIMITS = { mission: 3, listing: 10, live: 1 } as const;

/**
 * See the header: events created from this unix second on are held to the
 * exact expiration. 2027-01-15 00:00 UTC. Every publisher of this version
 * already sets the exact expiration; the date only decides how long events
 * of older versions, which cannot, are still accepted. Move it to the day
 * the new version has reached its users.
 */
export const EXACT_EXPIRATION_FROM = 1_799_971_200;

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
  meal_sharing: { mode: 'LISTING', maxLeadDays: 3 },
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

/**
 * Domains with no model-selection step at all (today: "goods" — its
 * payload carries no `model` tag, by design). For these, the domain id
 * itself is what determines the operating mode/policy. Kept as its own
 * small map, separate from MODEL_POLICIES (which stays exactly what its
 * name says — a lookup by model id), rather than overloading one map
 * with two different kinds of keys.
 */
export const MODELLESS_DOMAIN_POLICIES: Record<string, ModelPolicy> = {
  goods: { mode: 'LISTING', maxLeadDays: 14 },
};

/**
 * Looks up the policy for a submission. Most domains have a model, and
 * `model` is looked up directly. A domain with no model-selection step
 * (see MODELLESS_DOMAIN_POLICIES) has no `model` at all — `domain` is
 * used instead in that case. Returns undefined if neither resolves,
 * exactly like an unrecognized model id would have before.
 */
export function getModelPolicy(model: string | undefined, domain: string): ModelPolicy | undefined {
  if (model) return MODEL_POLICIES[model];
  return MODELLESS_DOMAIN_POLICIES[domain];
}

/**
 * The policy of a published listing, from its `domain` and `model` tags.
 * A listing of a modelless domain is published with its domain id as the
 * `model` tag, so that case is resolved here and not in getModelPolicy.
 */
export function policyForListingTags(domain: string, model: string): ModelPolicy | undefined {
  const byModel = MODEL_POLICIES[model];
  if (byModel) return byModel;
  return model === domain ? MODELLESS_DOMAIN_POLICIES[domain] : undefined;
}

// ═══════════════════════════════════════════════════════════════════════
// 3. Verdicts and the structure check (RECEIVE)
// ═══════════════════════════════════════════════════════════════════════

export type Verdict<T> =
  | { ok: true; value: T }
  | { ok: false; reason: string; blacklist: boolean };

function pass<T>(value: T): Verdict<T> {
  return { ok: true, value };
}

/** The event is wrong and its (verified) author is to be blacklisted. */
function violation(reason: string): { ok: false; reason: string; blacklist: true } {
  return { ok: false, reason, blacklist: true };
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
  if (record.content.length > MAX_CONTENT_CHARS) return drop('content is too large');

  if (!Array.isArray(record.tags)) return drop('tags is not an array');
  if (record.tags.length > MAX_TAGS) return drop('too many tags');

  for (const tag of record.tags) {
    if (!Array.isArray(tag) || tag.length < 1 || tag.length > MAX_TAG_ITEMS) return drop('a tag is not an array of 1 to 8 items');

    for (const item of tag) {
      if (typeof item !== 'string' || item.length > MAX_TAG_VALUE_CHARS) return drop('a tag item is not a short string');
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
  return event.tags.some((t) => t[0] === 't' && t[1] === DELETION_TAG_VALUE);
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

/** Exact expiration of a LIVE claim or a LIVE message. */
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

/**
 * Turns the value of a datetime-local field into an ISO time with `Z`, read
 * in the local time zone of the device it was typed on. The publisher stores
 * this, so that every receiver gets the same instant.
 */
export function zonedFromLocalDateTime(value: string): string | null {
  if (!UNZONED_DATETIME.test(value)) return null;
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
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

/**
 * Judges the expiration tag of an event whose kind has one fixed lifetime.
 * Old events: present and not beyond the lifetime. New events: exactly it.
 */
function checkFixedExpiration(event: NostrEvent, expected: number, cutover: number): Verdict<number> {
  const expiresAt = expirationOf(event);

  if (expiresAt === null) return violation('expiration tag is missing or malformed');
  if (expiresAt > expected) return violation('expiration is later than the lifetime of this kind allows');
  if (event.created_at >= cutover && expiresAt !== expected) {
    return violation('expiration is not created_at plus the lifetime of this kind');
  }

  return pass(expiresAt);
}

// The widest spread of time zones: UTC−12 to UTC+14.
const TZ_LATEST_OFFSET_SECS = 14 * 3600;
const TZ_EARLIEST_OFFSET_SECS = 12 * 3600;

function checkListingExpiration(
  event: NostrEvent,
  policy: ListingModelPolicy,
  content: Record<string, any>,
  cutover: number,
): Verdict<number> {
  const expiresAt = expirationOf(event);
  const ceiling = event.created_at + ABSOLUTE_MAX_VALIDITY_DAYS * 86400;

  if (expiresAt === null) return violation('expiration tag is missing or malformed');
  if (expiresAt > ceiling) return violation('expiration is later than the lifetime of a listing allows');

  // Old events: only the ceiling.
  if (event.created_at < cutover) return pass(expiresAt);

  const reference = policy.referenceField ? parseReferenceTimestamp(content[policy.referenceField]) : null;

  if (reference && !reference.zoned) {
    // The wall-clock time of the publisher's zone is not known, only that
    // every zone lies within -12h..+14h of UTC.
    const lead = policy.maxLeadDays * 86400;
    const inWindow =
      expiresAt >= reference.ts - TZ_LATEST_OFFSET_SECS &&
      expiresAt <= reference.ts + TZ_EARLIEST_OFFSET_SECS &&
      expiresAt > event.created_at &&
      expiresAt - event.created_at <= lead;

    return inWindow ? pass(expiresAt) : violation('expiration does not match the reference date');
  }

  const expected = listingExpiration(policy, content, event.created_at);

  if (expected.ok === false) return violation(`reference date rejected: ${expected.error}`);
  if (expected.expiresAt !== expiresAt) return violation('expiration does not match the listing policy');

  return pass(expiresAt);
}

// ═══════════════════════════════════════════════════════════════════════
// 6. Rule check of a verified event (APPLY)
// ═══════════════════════════════════════════════════════════════════════

export interface RuleContext {
  /** Current unix seconds: the synchronised time if there is one, else the device clock. */
  nowSecs: number;
  /** True if `nowSecs` comes from TimeSync. Only then may a time-window violation blacklist. */
  timeTrusted: boolean;
  /** Overrides EXACT_EXPIRATION_FROM (tests, or a later change without a new build). */
  exactExpirationFrom?: number;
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

export interface ValidatedDm {
  type: 'dm';
  recipient: string;
  expiresAt: number;
}

export type Validated =
  | ValidatedListing
  | ValidatedMission
  | ValidatedTombstone
  | ValidatedLive
  | ValidatedDm;

/** True for the kinds the pipeline handles. */
export function isKnownKind(kind: number): boolean {
  return kind === LISTING_KIND || kind === MISSION_KIND || kind === LIVE_KIND || kind === ENCRYPTED_KIND;
}

/**
 * Judges a verified event by the rules of its kind. A blacklist verdict
 * means the author produced something our publisher never does.
 */
export function validateEvent(event: NostrEvent, ctx: RuleContext): Verdict<Validated> {
  if (event.created_at > ctx.nowSecs + EVENT_MAX_FUTURE_SECS) {
    return ctx.timeTrusted
      ? violation('created_at is too far in the future')
      : drop('created_at is too far in the future (time not synchronised, nobody blamed)');
  }

  const cutover = ctx.exactExpirationFrom ?? EXACT_EXPIRATION_FROM;

  switch (event.kind) {
    case LISTING_KIND:
      return isTombstone(event) ? validateTombstone(event, cutover) : validateListing(event, cutover);
    case MISSION_KIND:
      return isTombstone(event) ? validateTombstone(event, cutover) : validateMission(event, cutover);
    case LIVE_KIND:
      return validateLive(event, cutover);
    case ENCRYPTED_KIND:
      return validateDm(event, cutover);
    default:
      return drop('unknown kind');
  }
}

function validateTombstone(event: NostrEvent, cutover: number): Verdict<Validated> {
  if (!onlyTagNames(event, ['d', 't', 'expiration'])) return violation('tombstone carries a tag it never has');

  const dTag = singleTag(event, 'd');
  if (!dTag) return violation('tombstone has no single d tag');

  const marks = tagValues(event, 't');
  if (marks.length !== 1 || marks[0] !== DELETION_TAG_VALUE) return violation('tombstone t tag is not exactly DELETE');

  if (event.content !== '') return violation('tombstone content is not empty');

  const expiration = checkFixedExpiration(event, tombstoneExpiration(event.kind, event.created_at), cutover);
  if (expiration.ok === false) return expiration;

  return pass({ type: 'tombstone', targetKind: event.kind, dTag, expiresAt: expiration.value });
}

function validateListing(event: NostrEvent, cutover: number): Verdict<Validated> {
  if (!onlyTagNames(event, ['d', 'domain', 'model', 'expiration', 'anypay', 'c', 't', 'g'])) {
    return violation('listing carries a tag it never has');
  }

  const dTag = singleTag(event, 'd');
  const domain = singleTag(event, 'domain');
  const model = singleTag(event, 'model');

  if (!dTag) return violation('listing has no single d tag');
  if (!domain) return violation('listing has no single domain tag');
  if (!model) return violation('listing has no single model tag');

  const policy = policyForListingTags(domain, model);
  if (!policy || policy.mode !== 'LISTING') return violation('listing model is unknown or not a listing model');

  const content = parseJsonObject(event.content);
  if (!content) return violation('listing content is not a JSON object');

  const interactionMode = content.interactionMode;
  if (!isInteractionMode(interactionMode)) return violation('listing has no valid interactionMode');

  const categoryIds = categoryIdsOf(content);
  if (categoryIds.length === 0) return violation('listing has no category');
  if (!sameList(tagValues(event, 'c'), categoryIds)) return violation('listing c tags do not match its categories');

  const onSite = interactionMode !== 'online';
  const online = interactionMode !== 'in_person';

  const expectedT: string[] = [];
  if (onSite) expectedT.push(`listing-${model}`);
  if (online) expectedT.push(`listing-online-${model}`);
  if (!sameList(tagValues(event, 't'), expectedT)) return violation('listing t tags do not match its interactionMode');

  const expectedG: string[] = [];

  if (onSite) {
    const start = startCoordinateOf(content.location);
    if (!start) return violation('an on-site listing has no location');

    const cell = encode(start.latitude, start.longitude, LISTING_GEOHASH_PRECISION);
    expectedG.push(cell, cell.slice(0, LISTING_GEOHASH_PRECISION - 1));
  }

  if (!sameList(tagValues(event, 'g'), expectedG)) return violation('listing g tags do not match its location');

  const expiration = checkListingExpiration(event, policy, content, cutover);
  if (expiration.ok === false) return expiration;

  return pass({ type: 'listing', dTag, expiresAt: expiration.value, domain, model, content });
}

function validateMission(event: NostrEvent, cutover: number): Verdict<Validated> {
  if (!onlyTagNames(event, ['d', 't', 'expiration', 'g'])) return violation('mission carries a tag it never has');

  const dTag = singleTag(event, 'd');
  if (!dTag) return violation('mission has no single d tag');

  const marks = tagValues(event, 't');
  if (marks.length !== 1 || marks[0] !== 'mission') return violation('mission t tag is not exactly "mission"');

  const content = parseJsonObject(event.content);
  if (!content) return violation('mission content is not a JSON object');

  if (typeof content.title !== 'string') return violation('mission title is not a string');
  if (typeof content.description !== 'string') return violation('mission description is not a string');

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
  } else {
    return violation('mission location is neither a point nor an area');
  }

  if (!sameList(tagValues(event, 'g'), expectedG)) return violation('mission g tag does not match its location');

  const expiration = checkFixedExpiration(event, missionExpiration(event.created_at), cutover);
  if (expiration.ok === false) return expiration;

  return pass({ type: 'mission', dTag, expiresAt: expiration.value, content });
}

const GEOHASH = /^[0-9bcdefghjkmnpqrstuvwxyz]{1,12}$/;
const LIVE_T_TAG = /^(need|offer)-(.+)$/;

function validateLive(event: NostrEvent, cutover: number): Verdict<Validated> {
  if (!onlyTagNames(event, ['d', 't', 'g', 'expiration'])) return violation('LIVE claim carries a tag it never has');

  const dTag = singleTag(event, 'd');
  if (!dTag) return violation('LIVE claim has no single d tag');

  const counter = singleTag(event, 't');
  const match = counter ? LIVE_T_TAG.exec(counter) : null;
  if (!match) return violation('LIVE claim t tag is not need-<model> or offer-<model>');

  const policy = MODEL_POLICIES[match[2]];
  if (!policy || policy.mode !== 'LIVE') return violation('LIVE claim model is unknown or not a LIVE model');

  const cell = singleTag(event, 'g');
  if (!cell || !GEOHASH.test(cell)) return violation('LIVE claim g tag is not a geohash');

  const content = parseJsonObject(event.content);
  if (!content) return violation('LIVE claim content is not a JSON object');

  const expiration = checkFixedExpiration(event, liveExpiration(event.created_at), cutover);
  if (expiration.ok === false) return expiration;

  return pass({ type: 'live', dTag, expiresAt: expiration.value, content });
}

function validateDm(event: NostrEvent, cutover: number): Verdict<Validated> {
  if (!onlyTagNames(event, ['p', 'expiration'])) return violation('message carries a tag it never has');

  const recipient = singleTag(event, 'p');
  if (!recipient || !HEX_64.test(recipient)) return violation('message has no single p tag with a pubkey');

  if (event.content === '') return violation('message content is empty');

  const expiration = checkFixedExpiration(event, liveExpiration(event.created_at), cutover);
  if (expiration.ok === false) return expiration;

  return pass({ type: 'dm', recipient, expiresAt: expiration.value });
}

/**
 * Judges the decrypted content of a LIVE message: what the LIVE flow sends,
 * a JSON object with a string `type` and a string `requestId`.
 */
export function validateDmPlaintext(plaintext: string): Verdict<{ type: string; requestId: string }> {
  const body = parseJsonObject(plaintext);

  if (!body || typeof body.type !== 'string' || typeof body.requestId !== 'string') {
    return violation('message content is not a LIVE message');
  }

  return pass({ type: body.type, requestId: body.requestId });
}

// ═══════════════════════════════════════════════════════════════════════
// 7. Rate limit
// ═══════════════════════════════════════════════════════════════════════

export type EntityClass = keyof typeof LIMITS;

export interface ActiveEntities {
  listing: string[];
  mission: string[];
  live: string[];
}

function entityClassOf(kind: number): EntityClass | null {
  if (kind === LISTING_KIND) return 'listing';
  if (kind === MISSION_KIND) return 'mission';
  if (kind === LIVE_KIND) return 'live';
  return null;
}

/**
 * The entities (their d tags, per class) one pubkey has active at
 * `nowSecs`, from the events it published. Per kind and d tag only the
 * newest event counts (on a tie the tombstone); that event makes the
 * entity active unless it is a tombstone or has expired. Events without a
 * valid expiration are not counted. Pass the events of ONE pubkey.
 */
export function activeEntities(events: readonly NostrEvent[], nowSecs: number): ActiveEntities {
  const newest = new Map<string, NostrEvent>();

  for (const event of events) {
    if (entityClassOf(event.kind) === null || expirationOf(event) === null) continue;

    const dTag = singleTag(event, 'd');
    if (!dTag) continue;

    const key = `${event.kind}:${dTag}`;
    const known = newest.get(key);

    if (
      !known ||
      event.created_at > known.created_at ||
      (event.created_at === known.created_at && isTombstone(event) && !isTombstone(known))
    ) {
      newest.set(key, event);
    }
  }

  const result: ActiveEntities = { listing: [], mission: [], live: [] };

  for (const event of newest.values()) {
    const entityClass = entityClassOf(event.kind);
    if (entityClass === null || isTombstone(event)) continue;
    if ((expirationOf(event) as number) <= nowSecs) continue;

    result[entityClass].push(singleTag(event, 'd') as string);
  }

  return result;
}

/** The first class in which the pubkey has more entities active than allowed, or null. */
export function limitViolation(active: ActiveEntities): EntityClass | null {
  for (const entityClass of Object.keys(LIMITS) as EntityClass[]) {
    if (active[entityClass].length > LIMITS[entityClass]) return entityClass;
  }

  return null;
}

/** How many more entities of this class the pubkey may publish. */
export function remainingSlots(active: ActiveEntities, entityClass: EntityClass): number {
  return Math.max(0, LIMITS[entityClass] - active[entityClass].length);
}
