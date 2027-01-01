/**
 * ReceiveVerifyApply.ts — The one path every incoming event takes, whatever
 * its kind (listing, mission, tombstone, LIVE claim, LIVE position), whichever
 * of the relays delivered it, whether a subscription, a query, a deep link
 * or the read-back of a publish brought it, and whether it is our own or
 * someone else's. There is no second route and no bypass for our own
 * events. It knows what a valid event is only through SharedValidationRules.ts
 * and where records live only through appDb.ts.
 *
 *   RECEIVE  parse the JSON, check the structure, drop blacklisted pubkeys,
 *            drop unknown kinds.
 *   DEDUP    drop what we already have (database; for LIVE the list the ride hands in),
 *            drop what is outdated, let only one copy of an event id be
 *            verified at a time.
 *   VERIFY   recompute the id, check the signature (and, for a message,
 *            decrypt it). Only from here on the pubkey is a confirmed signer.
 *   APPLY    judge the event by its kind's rules. A violation blacklists the
 *            confirmed signer and deletes everything of theirs we hold.
 *   PERSIST  one database transaction decides against the stored state and
 *            writes; an entry the person has blocked is not taken. LIVE
 *            events are not persisted.
 *
 * RELAYS
 * A relay that delivers something no honest relay delivers is blocked for
 * RELAY_BLOCK_SECS (persisted, so a restart does not forgive it): a message
 * that is not an event, an event whose id does not match its content, an
 * invalid signature, the same event twice in one answer. The rest of that
 * relay's answer is dropped. Not a fault of the relay: an unknown kind, an
 * event of a blacklisted pubkey, an event that breaks a rule (anybody can
 * sign one), an oversized event, and duplicates across pages, queries or
 * subscriptions.
 *
 * The cheap and safe drops come first: anything dropped on a claim alone (a
 * pubkey, an id, a version number) can only lose the event itself, never
 * accept or blame anybody.
 *
 * WHAT THE CALLER GETS
 * Every event ends in an IngestResult — stored, deleted, known, stale,
 * rejected — so the caller (the orchestrator) can update what the user sees
 * without knowing any rule. Blacklisting also reaches the caller through
 * `onBlacklisted`, because the person can block someone at any time.
 */

import { getEventHash, verifyEvent, type Event as NostrEvent } from 'nostr-tools/pure';
import {
  BLACKLIST_MAX_ENTRIES,
  BLACKLIST_TTL_SECS,
  RELAY_BLOCK_SECS,
  entryKey,
  getDb,
  IDX_AUTHOR,
  IDX_BLACKLISTED_AT,
  IDX_EVENT_ID,
  STORE_BLACKLIST,
  STORE_LISTINGS,
  STORE_MISSIONS,
  STORE_RELAY_BLOCKS,
  STORE_TOMBSTONES,
  tombstoneId,
  type BlacklistRecord,
  type RelayBlockRecord,
  type TombstoneRecord,
} from './appDb';
import type { ListingRecord, MissionLocation, MissionRecord } from './appStore';
import {
  BEACON_KIND,
  LISTING_KIND,
  MISSION_KIND,
  hasLabel,
  isKnownKind,
  parseEventShape,
  startCoordinateOf,
  validateAcceptPlaintext,
  validatePositionPlaintext,
  POSITION_KIND,
  type LivePositionMessage,
  type LiveAccept,
  validateEvent,
  type Validated,
  type ValidatedListing,
  type ValidatedLive,
  type ValidatedMission,
  type ValidatedTombstone,
  type Verdict,
} from './SharedValidationRules';
import {
  LIVE_END_TTL_SECS,
} from '../live/liveTimings';
import { getNow, cachedNow } from './TimeSync';
import { IdbError } from '../idb';

export type { NostrEvent };

// ═══════════════════════════════════════════════════════════════════════
// Types
// ═══════════════════════════════════════════════════════════════════════

export interface IngestItem {
  /** The parsed JSON value of the event, or the JSON text itself. */
  raw: unknown;
  relay?: string;
}

export interface BlacklistInfo {
  pubkey: string;
  reason: string;
  /** Ids of the listing and mission records that were deleted along with it. */
  listings: string[];
  missions: string[];
}

export type IngestResult =
  /** A listing or mission was written. */
  | { status: 'stored'; entity: ListingRecord | MissionRecord }
  /** A listing or mission is gone: retired by a tombstone, or its newest version had expired. */
  | { status: 'deleted'; entity: 'listing' | 'mission'; id: string; cause: 'tombstone' | 'expired' }
  /** A LIVE claim that passed. Not persisted. `accept`: a driver's accept that was meant for us, decrypted. */
  | { status: 'live'; event: NostrEvent; claim: ValidatedLive; accept?: LiveAccept }
  /** The encrypted position (and quick reply) of the other side of a match, decrypted. Not persisted. */
  | { status: 'position'; event: NostrEvent; matchId: string; position: LivePositionMessage }
  /** A relay event that passed: the address it names. Not persisted. */
  | { status: 'relay'; url: string }
  /** A beacon that passed: who, where, since when. Not persisted. */
  | { status: 'beacon'; pubkey: string; geohash: string; createdAt: number }
  /** Already held. For a listing or mission: the record that is stored. */
  | { status: 'known'; entity?: ListingRecord | MissionRecord }
  /** An older version than the one held, or retired by a tombstone. */
  | { status: 'stale' }
  /**
   * `malformed` is set when the input could not even be read as an event (not JSON, wrong structure).
   * `relayBlocked` is set when the event was dropped because its relay is (now) blocked.
   */
  | {
      status: 'rejected';
      stage: 'receive' | 'verify' | 'apply';
      reason: string;
      blacklisted?: BlacklistInfo;
      malformed?: true;
      relayBlocked?: true;
    }
  /** `unsaved`: the event was not judged or not written (database, no time), so it has to be asked for again. */
  | { status: 'error'; reason: string; unsaved?: boolean };

export interface PipelineDeps {
  /** The validated current time in unix seconds, or null if there is none (default: TimeSync's `getNow`). Without it the pipeline does nothing. */
  getNow?: () => Promise<number | null>;
  /** The same without fetching, for checks that cannot wait (default: TimeSync's `cachedNow`). */
  cachedNow?: () => number | null;
  computeId?: (event: NostrEvent) => string;
  verifySignature?: (event: NostrEvent) => boolean;
  /** Decrypts what the author encrypted for us; null if it cannot be read. Needs the secret key, so the caller provides it. */
  decrypt?: (event: NostrEvent) => Promise<string | null> | string | null;
  /**
   * A tombstone that must not take effect yet: the person's own deletion that not every section has confirmed.
   * The entry stays until they have (outbox.ts).
   */
  isHeldBack?: (event: NostrEvent) => boolean;
  /** Called whenever a pubkey was blacklisted, with what was deleted. */
  onBlacklisted?: (info: BlacklistInfo) => void;
  /** Called when a relay was blocked, so the connection can be closed. */
  onRelayBlocked?: (url: string, reason: string) => void;
  /** Where the relay block is logged. */
  warn?: (message: string) => void;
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

function isPersistentKind(kind: number): boolean {
  return kind === LISTING_KIND || kind === MISSION_KIND;
}

/**
 * Whether version `a` of an entity beats version `b`: the newer `created_at`
 * wins; within the same second the smaller event id wins. Listings,
 * missions and tombstones are compared alike — a tombstone has no
 * advantage over a live version.
 */
export function beats(a: { id: string; created_at: number }, b: { id: string; created_at: number }): boolean {
  return a.created_at > b.created_at || (a.created_at === b.created_at && a.id < b.id);
}

/** Whether something held for the entity (its version or its tombstone) beats the event, which makes the event outdated. */
export function isOutdated(event: { id: string; created_at: number }, state: EntityState | undefined): boolean {
  if (!state) return false;

  for (const held of [state.entity, state.tomb]) {
    if (held && beats({ id: held.eventId, created_at: held.createdAt }, event)) return true;
  }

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
    uid: v.content.uid as string,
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
    uid: content.uid as string,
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

interface Outcome {
  result: IngestResult;
  /** True if the event id is settled, so a copy waiting for it need not be looked at. */
  closes: boolean;
  /** Set if the relay that delivered it is to blame: it handed over an event that is not what its id and signature say. */
  relayFault?: string;
}

function rejected(stage: 'receive' | 'verify' | 'apply', reason: string, blacklisted?: BlacklistInfo): IngestResult {
  return blacklisted ? { status: 'rejected', stage, reason, blacklisted } : { status: 'rejected', stage, reason };
}

export function createPipeline(overrides: PipelineDeps = {}) {
  const deps = {
    getNow: overrides.getNow ?? getNow,
    cachedNow: overrides.cachedNow ?? cachedNow,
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
    isHeldBack: overrides.isHeldBack,
    onBlacklisted: overrides.onBlacklisted,
    onRelayBlocked: overrides.onRelayBlocked,
    warn: overrides.warn ?? ((message: string) => console.warn(message)),
    blacklistMax: overrides.blacklistMax ?? BLACKLIST_MAX_ENTRIES,
  };

  /** pubkey → unix second at which its blacklist entry ends. */
  const blacklist = new Map<string, number>();
  let ready: Promise<void> | null = null;

  /** Event ids being verified right now; resolves true if that settled the id. */
  const inFlight = new Map<string, Promise<boolean>>();
  /** relay URL → unix second at which its block ends. */
  const relayBlocks = new Map<string, number>();
  /** Writes of relay blocks to the database that are under way. */
  const relayBlockWrites = new Set<Promise<void>>();

  /**
   * For the block and blacklist lookups only. 0 while no validated time is at
   * hand, which keeps every entry in force. Everything that stamps or judges by
   * the time asks `getNow()` itself.
   */
  const heldSecs = () => deps.cachedNow() ?? 0;

  // ─── blacklist ───────────────────────────────────────────────────────

  /** Loads the blacklist from the database. Called by every ingest; runs once. */
  function init(): Promise<void> {
    if (!ready) {
      ready = (async () => {
        const db = await getDb();
        for (const row of await db.getAll<BlacklistRecord>(STORE_BLACKLIST)) blacklist.set(row.pubkey, row.expiresAt);

        // No time is needed here (init reads the database only): every stored block is kept until
        // `releaseExpiredRelays()` has a validated time to judge it by.
        for (const row of await db.getAll<RelayBlockRecord>(STORE_RELAY_BLOCKS)) relayBlocks.set(row.url, row.expiresAt);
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

    if (until <= heldSecs()) {
      blacklist.delete(pubkey);
      return false;
    }

    return true;
  }

  /**
   * Blacklists a pubkey and deletes everything of it that is held, in one
   * transaction. The size limit drops the oldest entries.
   */
  async function blacklistPubkey(pubkey: string, reason: string, at: number): Promise<BlacklistInfo> {
    const db = await getDb();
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

    const info: BlacklistInfo = { pubkey, reason, listings: removed.listings, missions: removed.missions };
    deps.onBlacklisted?.(info);

    return info;
  }

  /** The person blocks a pubkey: the same entry and clean-up as for a violation. False without a validated time. */
  async function block(pubkey: string): Promise<boolean> {
    await init();
    const now = await deps.getNow();
    if (now === null) return false;

    await blacklistPubkey(pubkey, 'blocked by the user', now);
    return true;
  }

  /**
   * The person blocks one entry: it is deleted if it is still the one on its slot, and no version of it is taken
   * again. Both or neither. False without a validated time.
   */
  async function blockEntry(kind: 'listing' | 'mission', author: string, dTag: string, uid: string): Promise<boolean> {
    await init();
    const now = await deps.getNow();
    if (now === null) return false;

    const db = await getDb();
    const record: BlacklistRecord = { pubkey: entryKey(author, dTag, uid), at: now, expiresAt: now + BLACKLIST_TTL_SECS };
    const storeName = kind === 'listing' ? STORE_LISTINGS : STORE_MISSIONS;

    await db.runTransaction([STORE_BLACKLIST, storeName], 'readwrite', async (tx) => {
      const entities = tx.objectStore(storeName);
      const held = await req<EntityRecord | undefined>(entities.get(`${author}:${dTag}`));

      await req(tx.objectStore(STORE_BLACKLIST).put(record));
      if (held?.uid === uid) await req(entities.delete(held.id));
    });

    blacklist.set(record.pubkey, record.expiresAt);
    return true;
  }

  /** Whether this entry, or everything of its author, is blocked. */
  async function isBlocked(author: string, dTag: string, uid: string): Promise<boolean> {
    await init();
    return isBlacklisted(author) || isBlacklisted(entryKey(author, dTag, uid));
  }

  // ─── relays ──────────────────────────────────────────────────────────

  function isRelayBlocked(url: string | undefined): boolean {
    if (!url) return false;

    const until = relayBlocks.get(url);
    return until !== undefined && until > heldSecs();
  }

  /** The relays that are blocked right now. */
  function blockedRelays(): string[] {
    return [...relayBlocks.keys()].filter((url) => isRelayBlocked(url));
  }

  /** Forgets the blocks that have run out and returns those relays, so the caller can connect to them again. */
  async function releaseExpiredRelays(): Promise<string[]> {
    const released: string[] = [];
    const now = await deps.getNow();
    if (now === null) return released;

    for (const [url, until] of relayBlocks) {
      if (until <= now) {
        relayBlocks.delete(url);
        released.push(url);
      }
    }

    return released;
  }

  /**
   * Blocks a relay for RELAY_BLOCK_SECS. It takes effect at once (in memory);
   * the database write finishes with the ingest call that caused it.
   */
  function faultRelay(url: string, reason: string, at: number): void {
    if (isRelayBlocked(url)) return;

    const record: RelayBlockRecord = { url, reason, at, expiresAt: at + RELAY_BLOCK_SECS };

    relayBlocks.set(url, record.expiresAt);
    deps.warn(`[relay] ${url} is blocked for ${RELAY_BLOCK_SECS / 3600} h: ${reason}`);
    deps.onRelayBlocked?.(url, reason);

    const write: Promise<void> = getDb()
      .then((db) => db.set(STORE_RELAY_BLOCKS, record))
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        relayBlockWrites.delete(write);
      });

    relayBlockWrites.add(write);
  }

  /** For a relay fault reported from outside the pipeline (the transport saw a message that is not JSON). */
  async function reportRelayFault(url: string, reason: string): Promise<void> {
    const now = await deps.getNow();
    if (now === null) return;

    faultRelay(url, reason, now);
    return Promise.all([...relayBlockWrites]).then(() => undefined);
  }

  // ─── RECEIVE ─────────────────────────────────────────────────────────


  function receive(item: IngestItem, now: number): { event: NostrEvent } | { result: IngestResult } {
    let value = item.raw;

    if (typeof value === 'string') {
      try {
        value = JSON.parse(value);
      } catch {
        if (item.relay) faultRelay(item.relay, 'sent a message that is not JSON', now);
        return { result: { status: 'rejected', stage: 'receive', reason: 'not valid JSON', malformed: true } };
      }
    }

    const shape = parseEventShape(value);

    if (shape.ok === false) {
      // An oversized event is something anybody can sign; everything else cannot come from an honest relay.
      if (item.relay && !shape.tooLarge) faultRelay(item.relay, `sent something that is not an event: ${shape.reason}`, now);
      return { result: { status: 'rejected', stage: 'receive', reason: shape.reason, malformed: true } };
    }

    const event = shape.value;

    if (isBlacklisted(event.pubkey)) return { result: rejected('receive', 'pubkey is blacklisted') };
    if (!isKnownKind(event.kind)) return { result: rejected('receive', 'unknown kind') };
    if (!hasLabel(event)) return { result: rejected('receive', 'no label') };

    // A beacon is judged by its rules here already: a faulty one is dropped unverified, and nobody is blocked for it.
    if (event.kind === BEACON_KIND) {
      const verdict = validateEvent(event, { nowSecs: now });
      if (verdict.ok === false) return { result: rejected('receive', verdict.reason) };
    }

    return { event };
  }

  function relayDropped(url: string): IngestResult {
    return { status: 'rejected', stage: 'receive', reason: `relay ${url} is blocked`, relayBlocked: true };
  }

  // ─── ingest ──────────────────────────────────────────────────────────

  async function ingest(raw: unknown, meta: Omit<IngestItem, 'raw'> = {}): Promise<IngestResult> {
    return (await ingestMany([{ raw, ...meta }]))[0];
  }

  /**
   * Runs the events of one answer (or one subscription event) through the
   * pipeline; the database is asked about all of them at once. An item whose
   * `relay` is set counts against that relay: the same event twice in one
   * call is a fault, and so is anything else this file calls one. Once a
   * relay is blocked, its remaining items in the call are dropped.
   * `seen`: the LIVE events a ride has taken already; those that pass are added. It belongs to the ride.
   */
  async function ingestMany(items: IngestItem[], seen?: Set<string>): Promise<IngestResult[]> {
    try {
      await init();
    } catch (err) {
      const failure: IngestResult = { status: 'error', reason: `blacklist could not be loaded: ${errorText(err)}`, unsaved: true };
      return items.map(() => failure);
    }

    const now = await deps.getNow();

    if (now === null) {
      const failure: IngestResult = { status: 'error', reason: 'no validated time', unsaved: true };
      return items.map(() => failure);
    }

    const results: IngestResult[] = new Array(items.length);
    const accepted: Array<{ index: number; event: NostrEvent; relay?: string }> = [];
    const delivered = new Set<string>();

    items.forEach((item, index) => {
      if (item.relay && isRelayBlocked(item.relay)) {
        results[index] = relayDropped(item.relay);
        return;
      }

      const received = receive(item, now);

      if ('result' in received) {
        results[index] = received.result;
        return;
      }

      if (item.relay) {
        const key = `${item.relay}\n${received.event.id}`;

        if (delivered.has(key)) {
          faultRelay(item.relay, 'delivered the same event twice in one answer', now);
          results[index] = relayDropped(item.relay);
          return;
        }

        delivered.add(key);
      }

      accepted.push({ index, event: received.event, relay: item.relay });
    });

    // A relay that was found at fault while the batch was read is not believed in the rest of it either.
    for (const a of accepted) {
      if (a.relay && isRelayBlocked(a.relay)) results[a.index] = relayDropped(a.relay);
    }

    const live = accepted.filter((a) => results[a.index] === undefined);

    let snapshot: Snapshot;

    try {
      snapshot = await loadSnapshot(live.filter((a) => isPersistentKind(a.event.kind)).map((a) => candidateOf(a.event)));
    } catch (err) {
      for (const a of live) results[a.index] = { status: 'error', reason: `database read failed: ${errorText(err)}`, unsaved: true };
      return results;
    }

    // The database snapshot was taken before this batch; an event that turns up twice in it must not be verified twice.
    const decided = new Set<string>();

    for (const { index, event, relay } of live) {
      if (relay && isRelayBlocked(relay)) {
        results[index] = relayDropped(relay);
        continue;
      }

      if (decided.has(event.id)) {
        results[index] = { status: 'known' };
        continue;
      }

      try {
        const outcome = await dedupAndProcess(event, snapshot, seen);
        results[index] = outcome.result;

        if (outcome.result.status === 'live' || outcome.result.status === 'position') seen?.add(event.id);

        if (outcome.relayFault && relay) faultRelay(relay, outcome.relayFault, now);

        // A failed verification leaves the id open: a genuine copy from another relay may follow.
        if (outcome.result.status !== 'error' && !(outcome.result.status === 'rejected' && outcome.result.stage !== 'apply')) {
          decided.add(event.id);
        }
      } catch (err) {
        results[index] = { status: 'error', reason: errorText(err), unsaved: isStorageError(err) };
      }
    }

    await Promise.all([...relayBlockWrites]);

    return results;
  }

  // ─── DEDUP ───────────────────────────────────────────────────────────

  async function dedupAndProcess(event: NostrEvent, snapshot: Snapshot, seen?: Set<string>): Promise<Outcome> {
    if (isPersistentKind(event.kind)) {
      const known = snapshot.known.get(event.id);

      if (known) {
        const result: IngestResult = 'kind' in known && (known.kind === 'listing' || known.kind === 'mission') ? { status: 'known', entity: known } : { status: 'known' };
        return { result, closes: true };
      }

      const dTag = firstTag(event, 'd');

      if (dTag && isOutdated(event, snapshot.states.get(tombstoneId(event.kind, event.pubkey, dTag)))) {
        return { result: { status: 'stale' }, closes: true };
      }
    } else if (seen?.has(event.id)) {
      return { result: { status: 'known' }, closes: true };
    }

    return runLocked(event);
  }

  /**
   * One copy of an event id is verified at a time. A copy that arrives while
   * another is being verified waits: if that one settled the id, the copy is
   * known; if it was refused as forged (wrong id or signature), the copy is
   * looked at on its own, because the forgery may have come first.
   */
  async function runLocked(event: NostrEvent): Promise<Outcome> {
    for (;;) {
      const running = inFlight.get(event.id);
      if (!running) break;
      if (await running) return { result: { status: 'known' }, closes: true };
    }

    let release!: (settled: boolean) => void;
    inFlight.set(event.id, new Promise<boolean>((resolve) => (release = resolve)));

    let settled = false;

    try {
      const outcome = await verifyApplyPersist(event);
      settled = outcome.closes;
      return outcome;
    } catch (err) {
      return { result: { status: 'error', reason: errorText(err), unsaved: isStorageError(err) }, closes: false };
    } finally {
      inFlight.delete(event.id);
      release(settled);
    }
  }

  // ─── VERIFY, APPLY, PERSIST ──────────────────────────────────────────

  async function verifyApplyPersist(event: NostrEvent): Promise<Outcome> {
    // VERIFY
    if (deps.computeId(event) !== event.id) {
      return {
        result: rejected('verify', 'event id does not match its content'),
        closes: false,
        relayFault: 'delivered an event whose id does not match its content',
      };
    }

    if (!deps.verifySignature(event)) {
      return { result: rejected('verify', 'invalid signature'), closes: false, relayFault: 'delivered an event with an invalid signature' };
    }

    let plaintext: string | null = null;

    if (event.kind === POSITION_KIND) {
      plaintext = deps.decrypt ? await deps.decrypt(event) : null;

      if (plaintext === null) {
        return { result: rejected('verify', 'message could not be decrypted'), closes: true };
      }
    }

    // APPLY
    // Asked right before the event is judged: it may have waited, or the device slept, since it arrived.
    const now = await deps.getNow();
    if (now === null) return { result: { status: 'error', reason: 'no validated time', unsaved: true }, closes: false };

    const verdict = validateEvent(event, { nowSecs: now });
    if (verdict.ok === false) return { result: await reject(event.pubkey, verdict, now), closes: true };

    const validated = verdict.value;
    let accept: LiveAccept | undefined;

    if (validated.type === 'position') {
      const parsed = validatePositionPlaintext(plaintext as string);
      if (parsed.ok === false) return { result: await reject(event.pubkey, parsed, now), closes: true };
      // The long lifetime belongs to the end of a match and to nothing else.
      if ((parsed.value.end !== undefined) !== (validated.expiresAt - event.created_at === LIVE_END_TTL_SECS)) {
        return { result: rejected('apply', 'position lifetime does not fit its content'), closes: true };
      }

      return { result: { status: 'position', event, matchId: validated.matchId, position: parsed.value }, closes: true };
    }

    if (validated.type === 'live' && typeof validated.content.accept === 'string') {
      // Readable only for the rider it is meant for; for everybody else this is a claim like any other.
      const text = deps.decrypt ? await deps.decrypt({ ...event, content: validated.content.accept }) : null;
      if (text !== null) {
        const parsed = validateAcceptPlaintext(text);
        if (parsed.ok === false) return { result: await reject(event.pubkey, parsed, now), closes: true };
        accept = parsed.value;
      }
    }

    // PERSIST
    return persist(event, validated, accept, now);
  }

  async function reject(pubkey: string, verdict: Extract<Verdict<unknown>, { ok: false }>, now: number): Promise<IngestResult> {
    if (!verdict.blacklist) return rejected('apply', verdict.reason);

    const info = await blacklistPubkey(pubkey, verdict.reason, now);
    return rejected('apply', verdict.reason, info);
  }

  async function persist(
    event: NostrEvent,
    validated: Validated,
    accept: LiveAccept | undefined,
    now: number,
  ): Promise<Outcome> {
    switch (validated.type) {
      case 'live':
        return { result: { status: 'live', event, claim: validated, accept }, closes: true };

      case 'tombstone':
        return persistTombstone(event, validated, now);

      case 'relay':
        return { result: { status: 'relay', url: validated.url }, closes: true };

      case 'beacon':
        return { result: { status: 'beacon', pubkey: event.pubkey, geohash: validated.geohash, createdAt: event.created_at }, closes: true };

      // Handled before persisting (see verifyApplyPersist).
      case 'position':
        return { result: { status: 'stale' }, closes: true };

      default:
        return persistEntity(event, validated, now);
    }
  }

  async function persistEntity(event: NostrEvent, validated: ValidatedListing | ValidatedMission, now: number): Promise<Outcome> {
    const db = await getDb();
    const storeName = entityStoreOf(event.kind);
    const entityId = `${event.pubkey}:${validated.dTag}`;
    const key = tombstoneId(event.kind, event.pubkey, validated.dTag);
    const expired = validated.expiresAt <= now;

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

      if (isOutdated(event, state)) return { status: 'stale' };

      // Asked here, inside the transaction: a block made while this event was being verified holds too.
      if (isBlacklisted(entryKey(event.pubkey, validated.dTag, record.uid))) return rejected('apply', 'blocked by the user');

      // This version beat everything held, the tombstone too: the tombstone has no more to do.
      if (tomb) await req(tombs.delete(key));

      if (expired) {
        // The newest version has run out: nothing to keep, and the older version it replaced must not come back.
        if (existing) await req(entities.delete(entityId));
        return { status: 'deleted', entity: validated.type, id: entityId, cause: 'expired' };
      }

      await req(entities.put(record));
      return { status: 'stored', entity: record };
    });

    return { result: outcome, closes: true };
  }

  async function persistTombstone(event: NostrEvent, validated: ValidatedTombstone, now: number): Promise<Outcome> {
    // An expired tombstone is not considered (see SharedValidationRules): the entity it retires has run out as well.
    if (validated.expiresAt <= now) return { result: { status: 'stale' }, closes: true };

    if (deps.isHeldBack?.(event)) return { result: { status: 'known' }, closes: false };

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

      if (isOutdated(event, state)) return { status: 'stale' };

      await req(tombs.put(tombstone));
      if (existing) await req(entities.delete(entityId));

      return {
        status: 'deleted',
        entity: event.kind === LISTING_KIND ? 'listing' : 'mission',
        id: entityId,
        cause: 'tombstone',
      };
    });

    return { result: outcome, closes: true };
  }

  // ─── stamps ──────────────────────────────────────────────────────────

  /** The newest `created_at` held for a slot, of the entry or of its tombstone; undefined: none. */
  async function latestStamp(kind: number, author: string, dTag: string): Promise<number | undefined> {
    const snapshot = await loadSnapshot([{ id: '', kind, author, dTag }]);
    const state = snapshot.states.get(tombstoneId(kind, author, dTag));
    const stamps = [state?.entity?.createdAt, state?.tomb?.createdAt].filter((v): v is number => v !== undefined);
    return stamps.length ? Math.max(...stamps) : undefined;
  }

  return {
    ingest,
    ingestMany,
    init,
    latestStamp,
    block,
    blockEntry,
    isBlocked,
    blockedRelays,
    releaseExpiredRelays,
    reportRelayFault,
  };
}

/** A failure of the database, not of the event (a request inside a transaction rejects with a DOMException). */
function isStorageError(err: unknown): boolean {
  return err instanceof IdbError || (typeof DOMException !== 'undefined' && err instanceof DOMException);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
