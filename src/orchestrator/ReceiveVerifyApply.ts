/**
 * ReceiveVerifyApply.ts — The one path every incoming event takes, whatever
 * its kind (listing, mission, tombstone, LIVE claim, LIVE message), whichever
 * of the relays delivered it, whether a subscription, a query, a deep link
 * or the read-back of a publish brought it, and whether it is our own or
 * someone else's. There is no second route and no bypass for our own
 * events. It knows what a valid event is only through SharedValidationRules.ts
 * and where records live only through appDb.ts.
 *
 *   RECEIVE  parse the JSON, check the structure, drop blacklisted pubkeys,
 *            drop unknown kinds.
 *   DEDUP    drop what we already have (database, or the session for LIVE),
 *            drop what is outdated, queue copies and variants of one event
 *            id so that only one is processed at a time.
 *   VERIFY   recompute the id, check the signature (and, for a message,
 *            decrypt it). Only from here on the pubkey is a confirmed signer.
 *   APPLY    judge the event by its kind's rules. A violation blacklists the
 *            confirmed signer and deletes everything of theirs we hold.
 *   PERSIST  one database transaction decides against the stored state and
 *            writes. LIVE events are not persisted.
 *
 * The cheap and safe drops come first: anything dropped on a claim alone (a
 * pubkey, an id, a version number) can only lose the event itself, never
 * accept or blame anybody.
 *
 * WHAT THE CALLER GETS
 * Every event ends in an IngestResult — stored, deleted, known, stale,
 * rejected — so the caller (the orchestrator) can update what the user sees
 * without knowing any rule. Blacklisting also reaches the caller through
 * `onBlacklisted`, because it can happen later than the event that
 * triggered it (the rate-limit check runs in the background).
 *
 * RATE LIMIT
 * More active entities of one pubkey than SharedValidationRules.LIMITS
 * allows is a suspicion first. The pubkey's events are fetched from all
 * relays (`fetchAuthorEvents`), run through this same pipeline (so only
 * verified events count, and tombstones and expirations are applied), and
 * the entities are counted again. Only if the count still exceeds the
 * limit is the pubkey blacklisted. For LIVE claims the check waits out one
 * claim lifetime first: a user who ends one session and starts the next
 * has two claims for up to that long and is not abusing anything.
 */

import { getEventHash, verifyEvent, type Event as NostrEvent } from 'nostr-tools/pure';
import {
  BLACKLIST_MAX_ENTRIES,
  BLACKLIST_TTL_SECS,
  getDb,
  IDX_AUTHOR,
  IDX_BLACKLISTED_AT,
  IDX_EVENT_ID,
  STORE_BLACKLIST,
  STORE_LISTINGS,
  STORE_MISSIONS,
  STORE_TOMBSTONES,
  tombstoneId,
  type BlacklistRecord,
  type TombstoneRecord,
} from './appDb';
import type { ListingRecord, MissionLocation, MissionRecord } from './appStore';
import {
  DELETION_TAG_VALUE,
  ENCRYPTED_KIND,
  LIMITS,
  LISTING_KIND,
  LIVE_KIND,
  LIVE_TTL_SECS,
  MISSION_KIND,
  isKnownKind,
  limitViolation,
  parseEventShape,
  startCoordinateOf,
  validateDmPlaintext,
  validateEvent,
  type ActiveEntities,
  type RuleContext,
  type Validated,
  type ValidatedListing,
  type ValidatedLive,
  type ValidatedMission,
  type ValidatedTombstone,
  type Verdict,
} from './SharedValidationRules';
import { timeSync } from './TimeSync';

export type { NostrEvent };

// ═══════════════════════════════════════════════════════════════════════
// Settings
// ═══════════════════════════════════════════════════════════════════════

/** Different events claiming one id that are queued at the same time; further ones are dropped. */
export const MAX_VARIANTS_PER_ID = 4;
/** LIVE event ids remembered for the session, oldest forgotten first. */
export const SESSION_SEEN_MAX = 5000;
/** A pubkey whose limits were checked is not checked again for this long. */
export const RECHECK_COOLDOWN_SECS = 300;
/** At most this many pubkeys are re-checked against the relays at the same time. */
export const MAX_CONCURRENT_RECHECKS = 2;
/** How long a LIVE suspicion waits before the claims are counted again: one claim lifetime plus a margin. */
export const LIVE_CONFIRM_DELAY_MS = (LIVE_TTL_SECS + 15) * 1000;

// ═══════════════════════════════════════════════════════════════════════
// Types
// ═══════════════════════════════════════════════════════════════════════

export type IngestSource = 'subscription' | 'query' | 'deeplink' | 'echo' | 'recheck';

export interface IngestItem {
  /** The parsed JSON value of the event, or the JSON text itself. */
  raw: unknown;
  relay?: string;
  source?: IngestSource;
}

export interface BlacklistInfo {
  pubkey: string;
  reason: string;
  /** Ids of the listing and mission records that were deleted along with it. */
  listings: string[];
  missions: string[];
}

export type IngestResult =
  /** A listing or mission was written. `replaced` is true if it replaced an older version. */
  | { status: 'stored'; entity: ListingRecord | MissionRecord; replaced: boolean }
  /** A listing or mission is gone: retired by a tombstone, or its newest version had expired. `removed` says whether a record was deleted. */
  | { status: 'deleted'; entity: 'listing' | 'mission'; id: string; cause: 'tombstone' | 'expired'; removed: boolean }
  /** A LIVE claim that passed. Not persisted. */
  | { status: 'live'; event: NostrEvent; claim: ValidatedLive }
  /** A LIVE message that passed, decrypted. Not persisted. */
  | { status: 'message'; event: NostrEvent; message: { type: string; requestId: string } }
  /** Already held. For a listing or mission: the record that is stored. */
  | { status: 'known'; entity?: ListingRecord | MissionRecord }
  /** An older version than the one held, or retired by a tombstone. */
  | { status: 'stale' }
  /** `malformed` is set when the input could not even be read as an event (not JSON, wrong structure). */
  | { status: 'rejected'; stage: 'receive' | 'verify' | 'apply'; reason: string; blacklisted?: BlacklistInfo; malformed?: true }
  | { status: 'error'; reason: string };

export interface PipelineDeps {
  /** Device clock in ms. */
  now?: () => number;
  /** The time the rules are judged by; by default the synchronised time. */
  ruleContext?: () => RuleContext;
  computeId?: (event: NostrEvent) => string;
  verifySignature?: (event: NostrEvent) => boolean;
  /** Decrypts a LIVE message; null if it cannot be read. Needs the secret key, so the caller provides it. */
  decrypt?: (event: NostrEvent) => Promise<string | null> | string | null;
  /** All events of one pubkey (all relevant kinds, all pages) from all relays. Without it a rate-limit suspicion cannot be confirmed and nobody is blacklisted for it. */
  fetchAuthorEvents?: (pubkey: string) => Promise<unknown[]>;
  /** Called whenever a pubkey was blacklisted, with what was deleted. */
  onBlacklisted?: (info: BlacklistInfo) => void;
  delay?: (ms: number) => Promise<void>;
  blacklistMax?: number;
}

// ═══════════════════════════════════════════════════════════════════════
// Database helpers
// ═══════════════════════════════════════════════════════════════════════

function req<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

type EntityRecord = ListingRecord | MissionRecord;
type KnownRecord = EntityRecord | TombstoneRecord;

/** What the database holds for one entity: its newest version and its tombstone. */
interface EntityState {
  entity?: { createdAt: number; eventId: string };
  tomb?: { createdAt: number; eventId: string };
}

interface Snapshot {
  known: Map<string, KnownRecord>;
  states: Map<string, EntityState>;
}

interface Candidate {
  id: string;
  kind: number;
  author: string;
  dTag: string | null;
}

function entityStoreOf(kind: number): string {
  return kind === LISTING_KIND ? STORE_LISTINGS : STORE_MISSIONS;
}

function firstTag(event: NostrEvent, name: string): string | null {
  const tag = event.tags.find((t) => t[0] === name);
  return tag && tag[1] ? tag[1] : null;
}

function claimsTombstone(event: NostrEvent): boolean {
  return event.tags.some((t) => t[0] === 't' && t[1] === DELETION_TAG_VALUE);
}

function isPersistentKind(kind: number): boolean {
  return kind === LISTING_KIND || kind === MISSION_KIND;
}

/**
 * Whether the held state makes an event outdated. A tombstone wins a tie
 * against a live version; between two live versions, or two tombstones, of
 * the same second the lower event id wins (NIP-01).
 */
export function isOutdated(
  event: { id: string; created_at: number },
  isTombstoneEvent: boolean,
  state: EntityState | undefined,
): boolean {
  if (!state) return false;

  const at = event.created_at;

  if (isTombstoneEvent) {
    if (state.tomb && (state.tomb.createdAt > at || (state.tomb.createdAt === at && state.tomb.eventId <= event.id))) return true;
    // A version newer than the tombstone means the entity was published again after it.
    if (state.entity && state.entity.createdAt > at) return true;
    return false;
  }

  if (state.tomb && state.tomb.createdAt >= at) return true;
  if (state.entity && (state.entity.createdAt > at || (state.entity.createdAt === at && state.entity.eventId <= event.id))) return true;

  return false;
}

/**
 * Reads, in ONE transaction, for all candidates: whether their event id is
 * already stored, and the stored state of their entity.
 */
async function loadSnapshot(candidates: Candidate[]): Promise<Snapshot> {
  const snapshot: Snapshot = { known: new Map(), states: new Map() };
  if (candidates.length === 0) return snapshot;

  const db = await getDb();

  await db.runTransaction([STORE_LISTINGS, STORE_MISSIONS, STORE_TOMBSTONES], 'readonly', async (tx) => {
    const listings = tx.objectStore(STORE_LISTINGS);
    const missions = tx.objectStore(STORE_MISSIONS);
    const tombs = tx.objectStore(STORE_TOMBSTONES);
    const work: Promise<void>[] = [];

    for (const c of candidates) {
      const byId = [listings, missions, tombs].map((s) => req<KnownRecord | undefined>(s.index(IDX_EVENT_ID).get(c.id)));

      work.push(
        Promise.all(byId).then((found) => {
          const hit = found.find((r) => r !== undefined);
          if (hit) snapshot.known.set(c.id, hit);
        }),
      );

      if (c.dTag) {
        const key = tombstoneId(c.kind, c.author, c.dTag);
        const entityStore = c.kind === LISTING_KIND ? listings : missions;

        work.push(
          Promise.all([
            req<EntityRecord | undefined>(entityStore.get(`${c.author}:${c.dTag}`)),
            req<TombstoneRecord | undefined>(tombs.get(key)),
          ]).then(([entity, tomb]) => {
            if (!entity && !tomb) return;

            snapshot.states.set(key, {
              entity: entity ? { createdAt: entity.createdAt, eventId: entity.eventId } : undefined,
              tomb: tomb ? { createdAt: tomb.createdAt, eventId: tomb.eventId } : undefined,
            });
          }),
        );
      }
    }

    await Promise.all(work);
  });

  return snapshot;
}

function candidateOf(event: NostrEvent): Candidate {
  return { id: event.id, kind: event.kind, author: event.pubkey, dTag: firstTag(event, 'd') };
}

// ═══════════════════════════════════════════════════════════════════════
// Records
// ═══════════════════════════════════════════════════════════════════════

function buildListingRecord(event: NostrEvent, v: ValidatedListing): ListingRecord {
  return {
    kind: 'listing',
    id: `${event.pubkey}:${v.dTag}`,
    eventId: event.id,
    author: event.pubkey,
    dTag: v.dTag,
    domain: v.domain,
    model: v.model,
    createdAt: event.created_at,
    expiresAt: v.expiresAt,
    location: startCoordinateOf(v.content.location),
    content: v.content,
  };
}

function buildMissionRecord(event: NostrEvent, v: ValidatedMission): MissionRecord {
  const content = v.content;

  return {
    kind: 'mission',
    id: `${event.pubkey}:${v.dTag}`,
    eventId: event.id,
    author: event.pubkey,
    dTag: v.dTag,
    location: content.location as MissionLocation,
    createdAt: event.created_at,
    expiresAt: v.expiresAt,
    content: {
      title: content.title,
      description: content.description,
      lanes: {
        brainstorming: content.lanes?.brainstorming ?? '',
        meetanddo: content.lanes?.meetanddo ?? '',
        petition: content.lanes?.petition ?? '',
        crowdfunding: content.lanes?.crowdfunding ?? '',
      },
    },
  };
}

// ═══════════════════════════════════════════════════════════════════════
// The pipeline
// ═══════════════════════════════════════════════════════════════════════

interface Group {
  /** The variants of this event id are processed one after the other: each waits for this. */
  tail: Promise<void>;
  fingerprints: Set<string>;
  pending: number;
  /** A variant was decided; the ones still waiting are dropped. */
  closed: boolean;
}

interface Outcome {
  result: IngestResult;
  /** True if the event id is settled and no other variant needs to be looked at. */
  closes: boolean;
}

function fingerprintOf(event: NostrEvent): string {
  return JSON.stringify([event.id, event.pubkey, event.created_at, event.kind, event.tags, event.content, event.sig]);
}

function rejected(stage: 'receive' | 'verify' | 'apply', reason: string, blacklisted?: BlacklistInfo): IngestResult {
  return blacklisted ? { status: 'rejected', stage, reason, blacklisted } : { status: 'rejected', stage, reason };
}

export function createPipeline(overrides: PipelineDeps = {}) {
  const deps = {
    now: overrides.now ?? (() => Date.now()),
    ruleContext: overrides.ruleContext ?? (() => timeSync.ruleContext()),
    computeId:
      overrides.computeId ??
      ((event: NostrEvent) => {
        try {
          return getEventHash(event);
        } catch {
          return '';
        }
      }),
    verifySignature: overrides.verifySignature ?? ((event: NostrEvent) => verifyEvent(event)),
    decrypt: overrides.decrypt,
    fetchAuthorEvents: overrides.fetchAuthorEvents,
    onBlacklisted: overrides.onBlacklisted,
    delay: overrides.delay ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
    blacklistMax: overrides.blacklistMax ?? BLACKLIST_MAX_ENTRIES,
  };

  /** pubkey → unix second at which its blacklist entry ends. */
  const blacklist = new Map<string, number>();
  let ready: Promise<void> | null = null;

  const groups = new Map<string, Group>();
  const sessionSeen = new Set<string>();
  /** LIVE claims seen this session, per pubkey: d tag → expiration. */
  const sessionLive = new Map<string, Map<string, number>>();

  /** Pubkeys whose suspicion is being confirmed against the relays right now (capped by MAX_CONCURRENT_RECHECKS). */
  const checking = new Set<string>();
  const lastChecked = new Map<string, number>();
  /** One limit check per pubkey at a time; an event that arrives meanwhile asks for another run afterwards. */
  const running = new Map<string, Promise<void>>();
  const runAgain = new Set<string>();
  const background = new Set<Promise<void>>();

  const currentSecs = () => deps.ruleContext().nowSecs;

  // ─── blacklist ───────────────────────────────────────────────────────

  /** Loads the blacklist from the database. Called by every ingest; runs once. */
  function init(): Promise<void> {
    if (!ready) {
      ready = (async () => {
        const db = await getDb();
        for (const row of await db.getAll<BlacklistRecord>(STORE_BLACKLIST)) blacklist.set(row.pubkey, row.expiresAt);
      })().catch((err) => {
        ready = null;
        throw err;
      });
    }

    return ready;
  }

  function isBlacklisted(pubkey: string): boolean {
    const until = blacklist.get(pubkey);
    if (until === undefined) return false;

    if (until <= currentSecs()) {
      blacklist.delete(pubkey);
      return false;
    }

    return true;
  }

  /**
   * Blacklists a pubkey and deletes everything of it that is held, in one
   * transaction. The size limit drops the oldest entries.
   */
  async function blacklistPubkey(pubkey: string, reason: string): Promise<BlacklistInfo> {
    const db = await getDb();
    const at = currentSecs();
    const record: BlacklistRecord = { pubkey, at, expiresAt: at + BLACKLIST_TTL_SECS };

    const removed = await db.runTransaction(
      [STORE_BLACKLIST, STORE_LISTINGS, STORE_MISSIONS, STORE_TOMBSTONES],
      'readwrite',
      async (tx) => {
        const list = tx.objectStore(STORE_BLACKLIST);
        await req(list.put(record));

        const ids = { listings: [] as string[], missions: [] as string[] };

        for (const [storeName, into] of [
          [STORE_LISTINGS, ids.listings],
          [STORE_MISSIONS, ids.missions],
          [STORE_TOMBSTONES, null],
        ] as const) {
          const store = tx.objectStore(storeName);
          const keys = await req(store.index(IDX_AUTHOR).getAllKeys(pubkey));

          for (const key of keys) {
            store.delete(key);
            if (into) into.push(String(key));
          }
        }

        const total = await req(list.count());
        const evicted: string[] = [];

        if (total > deps.blacklistMax) {
          const oldest = await req(list.index(IDX_BLACKLISTED_AT).getAllKeys(undefined, total - deps.blacklistMax));

          for (const key of oldest) {
            list.delete(key);
          }

          // The index lists primary keys: the pubkeys themselves.
          for (const key of oldest) evicted.push(String(key));
        }

        return { ...ids, evicted };
      },
    );

    blacklist.set(pubkey, record.expiresAt);
    for (const gone of removed.evicted) blacklist.delete(gone);
    sessionLive.delete(pubkey);

    const info: BlacklistInfo = { pubkey, reason, listings: removed.listings, missions: removed.missions };
    deps.onBlacklisted?.(info);

    return info;
  }

  // ─── RECEIVE ─────────────────────────────────────────────────────────

  function receive(item: IngestItem): { event: NostrEvent } | { result: IngestResult } {
    let value = item.raw;

    if (typeof value === 'string') {
      try {
        value = JSON.parse(value);
      } catch {
        return { result: { status: 'rejected', stage: 'receive', reason: 'not valid JSON', malformed: true } };
      }
    }

    const shape = parseEventShape(value);
    if (shape.ok === false) return { result: { status: 'rejected', stage: 'receive', reason: shape.reason, malformed: true } };

    const event = shape.value;

    if (isBlacklisted(event.pubkey)) return { result: rejected('receive', 'pubkey is blacklisted') };
    if (!isKnownKind(event.kind)) return { result: rejected('receive', 'unknown kind') };

    return { event };
  }

  // ─── ingest ──────────────────────────────────────────────────────────

  async function ingest(raw: unknown, meta: Omit<IngestItem, 'raw'> = {}): Promise<IngestResult> {
    return (await ingestMany([{ raw, ...meta }]))[0];
  }

  /** Runs a batch of events through the pipeline; the database is asked about all of them at once. */
  async function ingestMany(items: IngestItem[]): Promise<IngestResult[]> {
    try {
      await init();
    } catch (err) {
      const failure: IngestResult = { status: 'error', reason: `blacklist could not be loaded: ${errorText(err)}` };
      return items.map(() => failure);
    }

    const results: IngestResult[] = new Array(items.length);
    const accepted: Array<{ index: number; event: NostrEvent }> = [];

    items.forEach((item, index) => {
      const received = receive(item);

      if ('result' in received) results[index] = received.result;
      else accepted.push({ index, event: received.event });
    });

    let snapshot: Snapshot;

    try {
      snapshot = await loadSnapshot(accepted.filter((a) => isPersistentKind(a.event.kind)).map((a) => candidateOf(a.event)));
    } catch (err) {
      for (const a of accepted) results[a.index] = { status: 'error', reason: `database read failed: ${errorText(err)}` };
      return results;
    }

    // The database snapshot was taken before this batch; an event that turns up twice in it must not be verified twice.
    const decided = new Set<string>();

    for (const { index, event } of accepted) {
      if (decided.has(event.id)) {
        results[index] = { status: 'known' };
        continue;
      }

      try {
        const result = await dedupAndProcess(event, snapshot);
        results[index] = result;

        // A failed verification leaves the id open: another variant of it may be the genuine one.
        if (result.status !== 'error' && !(result.status === 'rejected' && result.stage !== 'apply')) decided.add(event.id);
      } catch (err) {
        results[index] = { status: 'error', reason: errorText(err) };
      }
    }

    return results;
  }

  // ─── DEDUP ───────────────────────────────────────────────────────────

  async function dedupAndProcess(event: NostrEvent, snapshot: Snapshot): Promise<IngestResult> {
    if (isPersistentKind(event.kind)) {
      const known = snapshot.known.get(event.id);

      if (known) return 'kind' in known && (known.kind === 'listing' || known.kind === 'mission') ? { status: 'known', entity: known } : { status: 'known' };

      const dTag = firstTag(event, 'd');

      if (dTag && isOutdated(event, claimsTombstone(event), snapshot.states.get(tombstoneId(event.kind, event.pubkey, dTag)))) {
        return { status: 'stale' };
      }
    } else if (sessionSeen.has(event.id)) {
      return { status: 'known' };
    }

    return runInGroup(event);
  }

  /**
   * Copies and variants of one event id: an identical copy is dropped, a
   * different variant waits for the one in progress, and once one variant is
   * decided the rest are dropped.
   */
  async function runInGroup(event: NostrEvent): Promise<IngestResult> {
    const fingerprint = fingerprintOf(event);
    let group = groups.get(event.id);

    if (group) {
      if (group.fingerprints.has(fingerprint)) return { status: 'known' };
      if (group.fingerprints.size >= MAX_VARIANTS_PER_ID) return rejected('receive', 'too many variants of one event id');

      group.fingerprints.add(fingerprint);
    } else {
      group = { tail: Promise.resolve(), fingerprints: new Set([fingerprint]), pending: 0, closed: false };
      groups.set(event.id, group);
    }

    const g = group;
    g.pending++;

    const run = g.tail.then(async (): Promise<IngestResult> => {
      if (g.closed) return { status: 'known' };

      try {
        const outcome = await verifyApplyPersist(event);
        if (outcome.closes) g.closed = true;
        return outcome.result;
      } catch (err) {
        return { status: 'error', reason: errorText(err) };
      }
    });

    g.tail = run.then(
      () => undefined,
      () => undefined,
    );

    try {
      return await run;
    } finally {
      g.pending--;
      if (g.pending === 0 && groups.get(event.id) === g) groups.delete(event.id);
    }
  }

  // ─── VERIFY, APPLY, PERSIST ──────────────────────────────────────────

  async function verifyApplyPersist(event: NostrEvent): Promise<Outcome> {
    // VERIFY
    if (deps.computeId(event) !== event.id) {
      return { result: rejected('verify', 'event id does not match its content'), closes: false };
    }

    if (!deps.verifySignature(event)) {
      return { result: rejected('verify', 'invalid signature'), closes: false };
    }

    let plaintext: string | null = null;

    if (event.kind === ENCRYPTED_KIND) {
      plaintext = deps.decrypt ? await deps.decrypt(event) : null;

      if (plaintext === null) {
        return { result: rejected('verify', 'message could not be decrypted'), closes: false };
      }
    }

    // APPLY
    const verdict = validateEvent(event, deps.ruleContext());
    if (verdict.ok === false) return { result: await reject(event.pubkey, verdict), closes: true };

    const validated = verdict.value;
    let message: { type: string; requestId: string } | null = null;

    if (validated.type === 'dm') {
      const parsed = validateDmPlaintext(plaintext as string);
      if (parsed.ok === false) return { result: await reject(event.pubkey, parsed), closes: true };

      message = parsed.value;
    }

    // PERSIST
    return persist(event, validated, message);
  }

  async function reject(pubkey: string, verdict: Extract<Verdict<unknown>, { ok: false }>): Promise<IngestResult> {
    if (!verdict.blacklist) return rejected('apply', verdict.reason);

    const info = await blacklistPubkey(pubkey, verdict.reason);
    return rejected('apply', verdict.reason, info);
  }

  async function persist(
    event: NostrEvent,
    validated: Validated,
    message: { type: string; requestId: string } | null,
  ): Promise<Outcome> {
    switch (validated.type) {
      case 'live':
        rememberSeen(event.id);
        noteLive(event.pubkey, validated.dTag, validated.expiresAt);
        scheduleLimitCheck(event.pubkey);
        return { result: { status: 'live', event, claim: validated }, closes: true };

      case 'dm':
        rememberSeen(event.id);
        return { result: { status: 'message', event, message: message as { type: string; requestId: string } }, closes: true };

      case 'tombstone':
        return persistTombstone(event, validated);

      default:
        return persistEntity(event, validated);
    }
  }

  async function persistEntity(event: NostrEvent, validated: ValidatedListing | ValidatedMission): Promise<Outcome> {
    const db = await getDb();
    const storeName = entityStoreOf(event.kind);
    const entityId = `${event.pubkey}:${validated.dTag}`;
    const key = tombstoneId(event.kind, event.pubkey, validated.dTag);
    const expired = validated.expiresAt <= currentSecs();

    const record = validated.type === 'listing' ? buildListingRecord(event, validated) : buildMissionRecord(event, validated);

    const outcome = await db.runTransaction([storeName, STORE_TOMBSTONES], 'readwrite', async (tx): Promise<IngestResult> => {
      const entities = tx.objectStore(storeName);
      const tombs = tx.objectStore(STORE_TOMBSTONES);

      const [existing, tomb, sameEvent] = await Promise.all([
        req<EntityRecord | undefined>(entities.get(entityId)),
        req<TombstoneRecord | undefined>(tombs.get(key)),
        req<IDBValidKey | undefined>(entities.index(IDX_EVENT_ID).getKey(event.id)),
      ]);

      if (existing?.eventId === event.id || sameEvent !== undefined) return { status: 'known', entity: existing };

      const state: EntityState = {
        entity: existing ? { createdAt: existing.createdAt, eventId: existing.eventId } : undefined,
        tomb: tomb ? { createdAt: tomb.createdAt, eventId: tomb.eventId } : undefined,
      };

      if (isOutdated(event, false, state)) return { status: 'stale' };

      if (expired) {
        // The newest version has run out: nothing to keep, and the older version it replaced must not come back.
        if (existing) await req(entities.delete(entityId));
        return { status: 'deleted', entity: validated.type, id: entityId, cause: 'expired', removed: !!existing };
      }

      await req(entities.put(record));
      return { status: 'stored', entity: record, replaced: !!existing };
    });

    if (outcome.status === 'stored') scheduleLimitCheck(event.pubkey);

    return { result: outcome, closes: true };
  }

  async function persistTombstone(event: NostrEvent, validated: ValidatedTombstone): Promise<Outcome> {
    // An expired tombstone is not considered (see SharedValidationRules): the entity it retires has run out as well.
    if (validated.expiresAt <= currentSecs()) return { result: { status: 'stale' }, closes: true };

    const db = await getDb();
    const storeName = entityStoreOf(event.kind);
    const entityId = `${event.pubkey}:${validated.dTag}`;
    const key = tombstoneId(event.kind, event.pubkey, validated.dTag);

    const tombstone: TombstoneRecord = {
      id: key,
      kind: event.kind,
      author: event.pubkey,
      dTag: validated.dTag,
      eventId: event.id,
      createdAt: event.created_at,
      expiresAt: validated.expiresAt,
    };

    const outcome = await db.runTransaction([storeName, STORE_TOMBSTONES], 'readwrite', async (tx): Promise<IngestResult> => {
      const entities = tx.objectStore(storeName);
      const tombs = tx.objectStore(STORE_TOMBSTONES);

      const [existing, held, sameEvent] = await Promise.all([
        req<EntityRecord | undefined>(entities.get(entityId)),
        req<TombstoneRecord | undefined>(tombs.get(key)),
        req<IDBValidKey | undefined>(tombs.index(IDX_EVENT_ID).getKey(event.id)),
      ]);

      if (held?.eventId === event.id || sameEvent !== undefined) return { status: 'known' };

      const state: EntityState = {
        entity: existing ? { createdAt: existing.createdAt, eventId: existing.eventId } : undefined,
        tomb: held ? { createdAt: held.createdAt, eventId: held.eventId } : undefined,
      };

      if (isOutdated(event, true, state)) return { status: 'stale' };

      await req(tombs.put(tombstone));
      if (existing) await req(entities.delete(entityId));

      return {
        status: 'deleted',
        entity: event.kind === LISTING_KIND ? 'listing' : 'mission',
        id: entityId,
        cause: 'tombstone',
        removed: !!existing,
      };
    });

    return { result: outcome, closes: true };
  }

  // ─── session memory for LIVE ─────────────────────────────────────────

  function rememberSeen(id: string): void {
    sessionSeen.add(id);

    if (sessionSeen.size > SESSION_SEEN_MAX) {
      const oldest = sessionSeen.values().next().value;
      if (oldest !== undefined) sessionSeen.delete(oldest);
    }
  }

  function noteLive(pubkey: string, dTag: string, expiresAt: number): void {
    let claims = sessionLive.get(pubkey);

    if (!claims) {
      claims = new Map();
      sessionLive.set(pubkey, claims);
    }

    claims.set(dTag, expiresAt);
  }

  // ─── rate limit ──────────────────────────────────────────────────────

  /** What a pubkey has active right now, from the database (listings, missions) and the session (LIVE). */
  async function activeNow(pubkey: string): Promise<ActiveEntities> {
    const db = await getDb();
    const nowSecs = currentSecs();

    const [listings, missions] = await Promise.all([
      db.getAllFromIndex<ListingRecord>(STORE_LISTINGS, IDX_AUTHOR, { query: pubkey }),
      db.getAllFromIndex<MissionRecord>(STORE_MISSIONS, IDX_AUTHOR, { query: pubkey }),
    ]);

    const live = [...(sessionLive.get(pubkey) ?? [])].filter(([, expiresAt]) => expiresAt > nowSecs).map(([dTag]) => dTag);

    return {
      listing: listings.filter((r) => r.expiresAt > nowSecs).map((r) => r.dTag),
      mission: missions.filter((r) => r.expiresAt > nowSecs).map((r) => r.dTag),
      live,
    };
  }

  function scheduleLimitCheck(pubkey: string): void {
    if (running.has(pubkey)) {
      runAgain.add(pubkey);
      return;
    }

    const task: Promise<void> = (async () => {
      do {
        runAgain.delete(pubkey);

        try {
          await checkLimits(pubkey);
        } catch {
          // A failed check changes nothing; the next event of this pubkey asks again.
        }
      } while (runAgain.has(pubkey));
    })().finally(() => {
      running.delete(pubkey);
      background.delete(task);
    });

    running.set(pubkey, task);
    background.add(task);
  }

  async function checkLimits(pubkey: string): Promise<void> {
    if (!deps.fetchAuthorEvents) return;
    if (isBlacklisted(pubkey)) return;

    const startedAt = currentSecs();
    const last = lastChecked.get(pubkey);
    if (last !== undefined && startedAt - last < RECHECK_COOLDOWN_SECS) return;

    let violated = limitViolation(await activeNow(pubkey));
    if (violated === null || checking.size >= MAX_CONCURRENT_RECHECKS) return;

    checking.add(pubkey);
    lastChecked.set(pubkey, startedAt);

    try {
      // Ending one LIVE session and starting the next overlaps by up to a claim lifetime. Let that run out before counting.
      if (violated === 'live') await deps.delay(LIVE_CONFIRM_DELAY_MS);

      const events = await deps.fetchAuthorEvents(pubkey);
      await ingestMany(events.map((raw) => ({ raw, source: 'recheck' as const })));

      violated = limitViolation(await activeNow(pubkey));

      if (violated !== null) {
        await blacklistPubkey(pubkey, `more than ${LIMITS[violated]} ${violated} entities active at the same time`);
      }
    } finally {
      checking.delete(pubkey);
    }
  }

  /** Resolves when the background work (rate-limit checks) that is running has finished. */
  async function idle(): Promise<void> {
    while (background.size > 0) await Promise.all([...background]);
  }

  return { ingest, ingestMany, init, isBlacklisted, idle, activeEntities: activeNow };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
