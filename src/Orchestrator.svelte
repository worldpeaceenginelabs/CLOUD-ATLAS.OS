<script lang="ts">
  // Orchestrator.svelte
  // -----------------------------------------------------------------------
  // The intelligent orchestration layer described in orchestrator-prompt.md:
  // it sits between the UI selection component (HexMenu.svelte), the
  // generic Nostr infrastructure (nostr.ts), the generic reactive store
  // (store.ts, via Orchestrator/appStore.ts), and the local persistence
  // layer for LISTING (idb.ts, via Orchestrator/listingPersistence.ts).
  //
  // It does NOT talk to Cesium at all. Cesium-side entity rendering and
  // click handling (marker sync, entity picking, showing EntityDetails)
  // live in cesium/EntityLayer.svelte, which reads the same Store this
  // component writes — orchestrator-prompt.md §9/§10: Cesium reads the
  // Store, it is never told about or driven by this component directly.
  //
  // ─── Integration contract ─────────────────────────────────────────────
  // Mounted once, persistently, alongside HexMenu/Cesium — it owns a
  // standing relay connection, the mission tombstone watcher, and whatever LIVE
  // heartbeat/expansion is currently in progress, none of which should be
  // torn down between individual user actions. New work arrives purely
  // through a prop, not an imperative method call: the parent tracks the
  // current pending intent as local reactive state and passes it straight
  // through — plain prop-down + a reactive statement, no event bus, no
  // wrapper/controller layer.
  //
  // Exactly one workflow (a LIVE search/offer, a LISTING search/offer, a
  // listing gap load or area switch, or a Mission publish) may run at a time. A new `submit`
  // or `missionSubmit` value while one is already active is ignored — the
  // only way to stop a running workflow is the Abort control this
  // component renders itself, right below the rest of its workflow-status
  // UI (relay connection, in-flight/sync state, errors, the current LIVE
  // match; the LISTING result list is its own component,
  // ListingResultList). `$appStore.inFlight` reflects
  // exactly this "a workflow is active" state for any other consumer that
  // needs it. `missionSubmit` drives its workflow through the same
  // beginWorkflow/endWorkflow/activeWorkflowToken mechanism as `submit` —
  // it is not a bounded operation of its own, just another workflow kind
  // funneled through the existing infrastructure.
  //
  // Two more props follow the exact same prop-down + reactive-statement
  // pattern as `submit`, each its own small isolated operation rather than
  // a bounded workflow (neither runs *through* beginWorkflow/endWorkflow):
  // `deleteRequest` (owner deletion, bubbled up from cesium/EntityDetails.svelte
  // via its parent) and `openDeepLink` (deep-link resolution: fetches one
  // specific replaceable resource by author + d-tag if it isn't already
  // known — App.svelte sets this from the current URL). `deleteRequest` is
  // however *refused* while a workflow is active (a delete racing an
  // in-flight publish of the same entity could leave the store showing
  // something already deleted); `openDeepLink` is a pure read and stays
  // ungated.
  // -----------------------------------------------------------------------

  import { onMount, onDestroy } from 'svelte';
  import { get } from 'svelte/store';
  import {
    NostrClient,
    DEFAULT_ENCRYPTED_KIND,
    buildFilter,
    type NostrEvent,
    type NostrFilter,
    type SubscriptionHandle,
  } from './nostr';
  import { encode, cells3x3, cells5x5, cellsInParent } from './orchestrator/geohash';
  import {
    getModelPolicy,
    ABSOLUTE_MAX_VALIDITY_DAYS,
    DELETION_TAG_VALUE,
    LIMITS,
    LISTING_KIND,
    LIVE_KIND,
    MISSION_KIND,
    MISSION_TTL_DAYS,
    liveExpiration,
    listingExpiration,
    missionExpiration,
    remainingSlots,
    tombstoneExpiration,
    zonedFromLocalDateTime,
    deviceTimeZone,
    type ListingModelPolicy,
  } from './orchestrator/SharedValidationRules';
  import { getNow } from './orchestrator/TimeSync';
  import { getKeypair, parseSecretKey, saveSecretKey } from './orchestrator/keyManager';
  import {
    appStore,
    type AppState,
    type LiveRecord,
    type ListingRecord,
    type MissionRecord,
    type MissionLocation,
    type MissionLanes,
    type DeepLink,
  } from './orchestrator/appStore';
  import { runRelayPages, type PagedEvent, type RelayPageQuery } from './orchestrator/pagedQuery';
  import {
    createPipeline,
    type IngestItem,
    type IngestResult,
    type IngestSource,
    type BlacklistInfo,
  } from './orchestrator/ReceiveVerifyApply';
  import {
    addInterval,
    unionIntervals,
    findGaps,
    claimFromRun,
    combineClaims,
    type Interval,
  } from './orchestrator/coverage';
  import { loadCoverage, saveCoverageSegment, type CoverageBySegment } from './orchestrator/coverageStore';
  import { buildListingRows, categoryIdsOf } from './orchestrator/listingView';
  import { tombstoneBlocks } from './orchestrator/tombstoneCheck';
  import {
    saveListing,
    deleteListing as deleteListingPersisted,
    loadAllListings,
  } from './orchestrator/listingPersistence';
  import {
    saveMission,
    deleteMission as deleteMissionPersisted,
    loadAllMissions,
  } from './orchestrator/missionPersistence';
  import { getSyncCursor, saveSyncCursor } from './orchestrator/syncCursorStore';
  import { sweepExpired, SWEEP_INTERVAL_MS } from './orchestrator/dbSweep';
  import { isInteractionMode, type LocationValue } from './hexmenu/domains';
  import LiveOverlay from './live/LiveOverlay.svelte';
  import ListingResultList from './listing/ListingResultList.svelte';

  // ─── Tuning constants (orchestrator's own policy, not infrastructure) ──

  const LIVE_G6_PRECISION = 6;
  /** Heartbeat fires this many seconds before the current claim would expire. */
  const LIVE_HEARTBEAT_LEAD_SECS = 20;
  const LIVE_EXPAND_EMPTY_INTERVAL_MS = 15_000;
  const LIVE_EXPAND_NOMATCH_INTERVAL_MS = 20_000;
  /** 0=start cell, 1=3×3, 2=4×4, 3=parent-prefix block — see orchestrator-prompt.md §2.4. */
  const LIVE_MAX_EXPAND_LEVEL = 3;

  const LISTING_SEARCH_PRECISION_INITIAL = 5;
  const LISTING_QUERY_TIMEOUT_MS = 15_000;
  /** A listing search shows the newest N listings per relay; older ones come page by page through the gap buttons. */
  const LISTING_PAGE_LIMIT = 100;
  /** Listings per tombstone question (one filter). */
  const LISTING_TOMBSTONE_BLOCK = 100;
  /** All relays mirror each other, so one complete answer is the full answer: a fetch counts as complete once this many relays have answered completely. */
  const MIN_COMPLETE_RELAYS = 1;

  const MISSION_QUERY_TIMEOUT_MS = 20_000;

  /** Mission sync pages are requested newest-first and walk backwards through `until`. A relay may answer with fewer events than this (its own cap) — the sync keeps going until a page brings nothing new. */
  const MISSION_SYNC_PAGE_LIMIT = 500;
  /** How far into the past a mission sync or live subscription reaches beyond its start, to absorb the clock skew of other clients and late propagation: the sync resumes this much before a relay's stored cursor, the live subscriptions start this much before now. */
  const MISSION_SYNC_OVERLAP_SECS = 3600;
  /** A relay whose sync run did not complete is retried after this delay, doubling on every further failure up to the maximum. */
  const MISSION_SYNC_RETRY_BASE_MS = 30_000;
  const MISSION_SYNC_RETRY_MAX_MS = 300_000;

  // ═══════════════════════════════════════════════════════════════════
  // Entry point (§1) — plain prop, no exported imperative methods
  // ═══════════════════════════════════════════════════════════════════

  interface HexMenuPayload {
    tags: string[][];
    content: string;
  }

  export let submit: { payload: HexMenuPayload; action: 'offer' | 'search' } | null = null;

  $: if (submit) handleSubmit(submit.payload, submit.action);

  /**
   * Owner-initiated deletion of one of the caller's own listings or
   * missions (see cesium/EntityDetails.svelte's and missions/
   * SwarmGovernance.svelte's Delete buttons). Same prop-down pattern as
   * `submit` — no exported imperative method, no bind:this. `id` is the
   * `${author}:${dTag}` logical id shown in the store; `kind` picks which
   * of the two (otherwise identical) tombstone flows applies.
   */
  export let deleteRequest: { id: string; kind: 'listing' | 'mission' } | null = null;

  $: if (deleteRequest) {
    if (deleteRequest.kind === 'mission') deleteOwnMission(deleteRequest.id);
    else deleteOwnListing(deleteRequest.id);
  }

  /**
   * A key pasted into the profile panel (see profile/ProfilePanel.svelte).
   * Same prop-down pattern as `deleteRequest`: a small isolated operation,
   * not a workflow. The outcome goes back through the Store only — the
   * running client keeps its old key, so success sets `reloadRequired`.
   */
  export let importKeyRequest: { input: string } | null = null;

  $: if (importKeyRequest) importKey(importKeyRequest.input);

  async function importKey(input: string) {
    appStore.update((s) => ({ ...s, keyImportError: null }));

    const sk = parseSecretKey(input);

    if (!sk) {
      appStore.update((s) => ({ ...s, keyImportError: 'invalid' }));
      return;
    }

    try {
      await saveSecretKey(sk);
      appStore.update((s) => ({ ...s, reloadRequired: true }));
    } catch (error) {
      console.warn('[Orchestrator] Could not save the imported key:', error);
      appStore.update((s) => ({ ...s, keyImportError: 'failed' }));
    }
  }

  /**
   * A newly created or edited mission (see missions/SwarmGovernance.svelte's
   * Submit/Save). Same prop-down pattern as `submit` — and, unlike
   * `deleteRequest`/`openDeepLink` below, a full workflow in the same sense
   * as a LIVE or LISTING submit: publishMission() runs through
   * beginWorkflow/endWorkflow/activeWorkflowToken and is refused while
   * another workflow is active, same as handleSubmit(). Fed from two
   * places — HexMenu's own "new mission" modal, and
   * cesium/EntityLayer.svelte's "existing mission" card — both funnel into
   * this one prop, same as any other Svelte event forwarding in this app.
   */
  export let missionSubmit: {
    dTag?: string;
    title: string;
    description: string;
    location: MissionLocation;
    lanes: MissionLanes;
  } | null = null;

  $: if (missionSubmit) publishMission(missionSubmit);

  /**
   * A deep link (author + d-tag + domain) to fetch and bring into the Store
   * if it isn't already known — the network-side half of opening a deep
   * link (cesium/EntityLayer.svelte does the Store-side half: selecting it
   * once present, across both listings and missions). The URL's domain
   * segment decides the kind (`mission` → MISSION_KIND, any other domain →
   * LISTING_KIND); the fetched event then goes through the normal
   * receive pipeline (ingestRaw) — not a second discovery mechanism.
   */
  export let openDeepLink: DeepLink | null = null;

  // Deep links are resolved explicitly from onMount after the Nostr client
  // exists. There is deliberately no reactive `openDeepLink` fetch here:
  // App.svelte may provide the prop before `client` has been initialized,
  // and a reactive statement depending only on openDeepLink would then
  // never rerun when client becomes available.

  // ─── Single active workflow (§1/§2 of the second review) ────────────
  //
  // Exactly one user-initiated workflow (a LIVE search/offer, a LISTING
  // search/offer, a listing gap load or area switch, or a Mission publish)
  // may run at a time.
  // `activeWorkflowToken` identifies whichever one is currently running —
  // every async workflow step captures it locally and checks it's still
  // current after each `await`, before touching the Store, so a stale
  // result from an already-aborted workflow can never land late. Not a
  // generation counter: since only one workflow can ever be active, a
  // single mutable reference is enough — the same identity-check pattern
  // LIVE's own `liveSession` guards already used.
  //
  // `$appStore.inFlight` doubles as "a workflow is active" for the UI
  // (nothing else ever sets it) — see the workflow-status template below,
  // which renders the actual Abort control.

  let activeWorkflowToken: symbol | null = null;

  function beginWorkflow(): symbol {
    const token = Symbol('workflow');
    activeWorkflowToken = token;
    appStore.update((s) => ({ ...s, inFlight: true, lastError: null }));
    return token;
  }

  /** The one and only place inFlight goes back to false — clears the workflow token first, so any already-in-flight await's guard check fails from this point on. */
  function endWorkflow(patch: Partial<AppState> = {}) {
    activeWorkflowToken = null;
    // lastError is reset here too (a patch can still set a fresh one): otherwise
    // a "still busy" notice from rejectWhileBusy() would outlive the workflow
    // that caused it.
    appStore.update((s) => ({ ...s, inFlight: false, lastError: null, ...patch }));
  }

  /**
   * A user action (submit, mission publish, delete) arrived while another
   * workflow is active. It is still refused — exactly one workflow at a time —
   * but visibly now: a bare console.warn left the UI believing the action had
   * gone through (EntityDetails closes/leaves edit mode optimistically).
   * Deliberately NOT setError(): that calls endWorkflow() and would end the
   * workflow that is legitimately running.
   */
  function rejectWhileBusy(what: string) {
    console.warn(`[Orchestrator] Ignoring ${what} — a workflow is already active. Use Abort first.`);
    appStore.update((s) => ({
      ...s,
      lastError: 'Still syncing — try again when it has finished (or abort it).',
    }));
  }

  /**
   * Stops whatever workflow is currently running. Network requests already
   * in flight (nostr.ts exposes no cancellation — see its query()/publish
   * primitives) are left to resolve naturally; every workflow function
   * checks activeWorkflowToken right after its own await and discards its
   * result once it no longer matches, so nothing an aborted workflow was
   * doing can still reach the Store after this runs.
   */
  function abortActiveWorkflow() {
    if (!activeWorkflowToken) return;

    activeWorkflowToken = null;

    if (liveSession) {
      cancelActiveLiveSession();
    }

    // A listing search keeps whatever it has loaded so far: its list stays
    // open and shows the partial result, the person can retry from there.
    appStore.update((s) => ({
      ...s,
      inFlight: false,
      lastError: null,
    }));
  }

  // ─── Nostr client lifecycle ─────────────────────────────────────────

  let client: NostrClient | null = null;
  let connectedRelays = 0;
  /** Runs the cleanup of expired records (dbSweep.ts) every SWEEP_INTERVAL_MS. */
  /** Stops the regular sync of the clock with the time services (TimeSync.ts). */

  // ─── LIVE session state — at most one active at a time (§11) ───────

  interface LiveSessionInternal {
    role: 'requester' | 'provider';
    model: string;
    dTag: string;
    content: Record<string, any>;
    location: { latitude: number; longitude: number };
    geohash: string;
    expandLevel: 0 | 1 | 2 | 3;
    expiresAt: number;
    status: 'searching' | 'matched' | 'expired' | 'cancelled';
    peerPubkey?: string;
    discoverySub?: SubscriptionHandle;
    dmSub?: SubscriptionHandle;
    /** Logical dedup of discovered counterpart claims, keyed by author pubkey. */
    seenCounterpartAuthors: Set<string>;
    /**
     * Driver (provider) side only — Rider (requester) sessions never
     * populate these, so a requester's own toLiveRecord() always exposes
     * offer: null and can never leak driver-only candidate/offer state
     * into the rider's UI.
     *
     * Discovered riders are presented one at a time for an explicit
     * Accept/Reject decision (see acceptLiveOffer/rejectLiveOffer) —
     * never auto-accepted. `candidateQueue` holds riders discovered while
     * another one is already being decided on or already accepted-and-
     * awaiting-confirmation; `currentOffer` is the one currently up for
     * decision.
     */
    candidateQueue: { pubkey: string; requestId: string; content: any }[];
    currentOffer: { pubkey: string; requestId: string; content: any } | null;
    /** True right after Accept is clicked, until we learn whether we won the race against any other driver who also accepted the same rider. */
    awaitingConfirmation: boolean;
    heartbeatTimer?: ReturnType<typeof setTimeout>;
    expandTimer?: ReturnType<typeof setInterval>;
    finalGraceTimer?: ReturnType<typeof setTimeout>;
  }

  let liveSession: LiveSessionInternal | null = null;

  // ─── LISTING: local cache + the active search ──────────────────────
  //
  // Every listing ever received is cached (IndexedDB, mirrored in
  // `cachedListings`). A search is a snapshot over that cache: it shows the
  // matching cached listings at once, then loads the newest page from the
  // relays and fills in what is new. `appStore.listings` is only the DRAWN
  // set — the caller's own listings plus the results of the active map
  // search — never the whole cache.

  const cachedListings = new Map<string, ListingRecord>();

  /** Loaded stretches of time per search segment (see coverage.ts), persisted in coverageStore.ts. */
  let coverage: CoverageBySegment = {};

  interface ListingSearchSession {
    /** 'map': on-site search, results are drawn on the globe. 'online': worldwide, results are listed only. */
    mode: 'map' | 'online';
    model: string;
    categoryIds: string[];
    /** Map only: which of the two cells the list currently looks at. */
    scope: 'nearby' | 'wider';
    /** Map only: geohash cells (precision 5 and its precision-4 parent) around the searched location. */
    cell5: string;
    cell4: string;
    /** Ids of the cached listings that belong to the list right now. */
    viewIds: Set<string>;
    /** Ids whose tombstone question enough relays (MIN_COMPLETE_RELAYS) answered completely in this session. Asked again, on the next fetch, until then. */
    checked: Set<string>;
    /** When the newest page of an area was last answered completely by enough relays (epoch ms, MIN_COMPLETE_RELAYS). No entry means the area is not loaded yet in this search — switching to it tries again. */
    fetched: Record<string, { at: number }>;
  }

  let listingSession: ListingSearchSession | null = null;
  /** The workflow token of the listing workflow the open list started, so closing the list only aborts its own work. */
  let listingWorkflowToken: symbol | null = null;
  let openNonce = 0;

  // ─── Mission tombstone watcher (§4) — runs for the component's whole lifetime ──

  // Missions are one global stream, so their tombstones are watched globally:
  // live here, the older ones are caught up by the mission sync.
  // Listing tombstones are not: a search asks for the tombstones of exactly
  // the listings it shows (see fetchTombstonesFor), and each relay is asked
  // once for the caller's own on connect (see checkOwnTombstonesOnRelay).
  // A tombstone only has to outlive the longest-lived copy of what it
  // retires — see tombstoneExpiration() in SharedValidationRules.ts.
  let missionTombstoneSub: SubscriptionHandle | null = null;

  // ─── Mission sync — paginated catch-up plus a standing live subscription ──

  let missionLiveSub: SubscriptionHandle | null = null;
  /** Relays with a sync run in flight — at most one run per relay at a time. */
  const missionSyncRunning = new Set<string>();
  /** Consecutive incomplete runs per relay — drives the retry back-off. */
  const missionSyncFailures = new Map<string, number>();
  const missionSyncRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let destroyed = false;

  // ─── The receive path: every incoming event goes through the pipeline ────
  //
  // Every place in this file that receives an event from a relay — listing
  // searches, mission syncs, live subscriptions, our own publish read-backs,
  // tombstone checks, deep-link fetches, LIVE claims and messages — hands it,
  // unchecked, to ingestRaw(). The pipeline (orchestrator/ReceiveVerifyApply.ts)
  // decides what the event is, whether to believe it and what to persist;
  // this file knows no rule of what a valid event is. All it does with the
  // answer is update what the person sees (applyResult).

  const pipeline = createPipeline({
    decrypt: (event) => {
      try {
        return client ? client.decrypt(event.pubkey, event.content) : null;
      } catch {
        return null;
      }
    },
    fetchAuthorEvents: (pubkey) => fetchAuthorEvents(pubkey),
    onBlacklisted: (info) => dropBlacklisted(info),
    onRelayBlocked: (url) => handleRelayBlocked(url),
  });

  /** A relay delivered something no honest relay delivers: stop using it (the pipeline keeps the block for 24 hours). */
  function handleRelayBlocked(url: string) {
    if (!client) return;

    client.blockRelay(url);

    if (client.getUsableRelayCount() === 0) {
      console.warn('[Orchestrator] Every relay is blocked. Nothing can be received or published until a block runs out.');
      setError('Every relay was blocked because it delivered invalid data. Nothing can be received or published for now.');
    }
  }

  /** The events of a query answer, each with the relay that delivered it. */
  function fromQuery(
    answer: { events: unknown[]; relays: string[] },
    source: IngestSource,
  ): IngestItem[] {
    return answer.events.map((raw, i) => ({ raw, relay: answer.relays[i], source }));
  }

  interface IngestHooks {
    live?: (result: Extract<IngestResult, { status: 'live' }>) => void;
    message?: (result: Extract<IngestResult, { status: 'message' }>) => void;
  }

  /** Runs the events through the pipeline and applies every result, in order. */
  async function ingestRaw(items: IngestItem[], hooks: IngestHooks = {}): Promise<IngestResult[]> {
    const results = await pipeline.ingestMany(items);

    for (const result of results) applyResult(result, hooks);

    return results;
  }

  /** What one pipeline result changes in memory. The database was written by the pipeline already. */
  function applyResult(result: IngestResult, hooks: IngestHooks = {}) {
    switch (result.status) {
      case 'stored':
      case 'known': {
        const entity = result.entity;

        if (!entity) return;

        if (entity.kind === 'listing') {
          cachedListings.set(entity.id, entity);
          adoptListing(entity);
        } else if (result.status === 'stored') {
          upsertMissionInStore(entity);
        }

        return;
      }

      case 'deleted':
        if (result.entity === 'listing') forgetListing(result.id);
        else removeMissionFromStore(result.id);
        return;

      case 'live':
        hooks.live?.(result);
        return;

      case 'message':
        hooks.message?.(result);
        return;

      default:
        return;
    }
  }

  /** A pubkey was blacklisted and everything of it deleted from the database: drop it from memory too. */
  function dropBlacklisted(info: BlacklistInfo) {
    for (const id of info.listings) forgetListing(id);
    for (const id of info.missions) removeMissionFromStore(id);
  }

  /**
   * The id and `created_at` of an event for the page walk — unless the
   * pipeline refused to read it as an event or its signature did not hold,
   * in which case it has no say in where the walk goes.
   */
  function pagedEventOf(raw: unknown, result: IngestResult): PagedEvent | null {
    if (result.status === 'rejected' && (result.stage === 'verify' || result.malformed || result.relayBlocked)) return null;
    if (typeof raw !== 'object' || raw === null) return null;

    const { id, created_at } = raw as { id?: unknown; created_at?: unknown };

    return typeof id === 'string' && typeof created_at === 'number' && Number.isInteger(created_at)
      ? { id, created_at }
      : null;
  }

  /**
   * One relay's answer to one filter, run through the pipeline before the
   * page walk (pagedQuery.ts) sees it: the walk's boundaries come from what
   * the pipeline accepted as events, not from what the relay claimed.
   */
  function relayPage(url: string, timeoutMs: number): RelayPageQuery {
    return async (filter) => {
      const answer = await client!.queryRelay(url, filter, { timeoutMs });
      const results = await ingestRaw(answer.events.map((raw) => ({ raw, relay: url, source: 'query' as const })));

      const events: PagedEvent[] = [];

      answer.events.forEach((raw, i) => {
        const paged = pagedEventOf(raw, results[i]);
        if (paged) events.push(paged);
      });

      return { events, complete: answer.complete };
    };
  }

  /** Events per page and pages at most when the pipeline asks the relays for everything one pubkey holds. */
  const AUTHOR_FETCH_PAGE_LIMIT = 100;
  const AUTHOR_FETCH_MAX_PAGES = 5;

  /**
   * Everything one pubkey has published that counts towards the limits
   * (listings, missions, their tombstones, LIVE claims), from all connected
   * relays, for the pipeline's rate-limit check. Capped: a pubkey with a
   * flood of events does not make the check endless — it is over the limit
   * long before the cap.
   */
  async function fetchAuthorEvents(pubkey: string): Promise<void> {
    if (!client) return;

    const base = buildFilter({ kinds: [LISTING_KIND, MISSION_KIND, LIVE_KIND], authors: [pubkey] });

    // Each relay's answer is run through the pipeline (relayPage) before the next page is asked for,
    // so what one relay claims can never take the place of what another really delivered.
    await Promise.all(
      client.getConnectedRelayUrls().map((url) =>
        runRelayPages(relayPage(url, LISTING_QUERY_TIMEOUT_MS), base, {
          since: horizonSecs(),
          limit: AUTHOR_FETCH_PAGE_LIMIT,
          maxPages: AUTHOR_FETCH_MAX_PAGES,
          shouldStop: () => destroyed,
        }),
      ),
    );
  }

  /** Lower bound for the `created_at` of our next event for this id: strictly newer than the newest version we know, so edit/delete in the same second stay ordered on every relay. */
  function nextCreatedAt(id: string): number | undefined {
    const known = cachedListings.get(id)?.createdAt ?? get(appStore).missions[id]?.createdAt;
    return known === undefined ? undefined : known + 1;
  }

  const TIME_UNAVAILABLE =
    'The time could not be checked online right now, so nothing can be done that depends on it. Check your connection and try again.';

  /**
   * The time as of the last `requireNow()`, carried forward by a stopwatch
   * (performance.now, no device clock). Every action that needs the time
   * (submit, search, delete, startup) asks `getNow()` first through
   * `requireNow()`; everything it triggers afterwards reads `nowSecs()`.
   */
  let workTime: { secs: number; perf: number } | null = null;

  /** The validated time from TimeSync (`getNow()`), or null if there is none: the caller must then do nothing. */
  async function requireNow(): Promise<number | null> {
    const secs = await getNow();
    if (secs === null) return null;

    workTime = { secs, perf: performance.now() };
    return secs;
  }

  /** The time to stamp an event we publish with. Null if there is no validated time: nothing is published then. */
  function publishTime(): Promise<number | null> {
    return requireNow();
  }

  /** `publishTime()`, but never older than the newest version we know of for `id`: an edit or a tombstone must be strictly newer than what it replaces. */
  async function stampFor(id: string): Promise<number | null> {
    const now = await publishTime();
    if (now === null) return null;

    const next = nextCreatedAt(id);
    return next === undefined ? now : Math.max(now, next);
  }

  /** `created_at` of the last claim we published per LIVE session: a status change within the second of a heartbeat must still be newer. */
  const liveLastCreatedAt = new Map<string, number>();

  /**
   * Asks the relays what the caller has published and still counts, runs it
   * through the pipeline (so only verified events count, and tombstones and
   * expirations apply), and says whether one more of this class may be
   * published. Sets the error and returns false if not.
   */
  async function checkPublishLimit(entityClass: 'listing' | 'mission'): Promise<boolean> {
    if (!client) return false;

    await fetchAuthorEvents(client.pubkey);

    const active = await pipeline.activeEntities(client.pubkey);

    if (remainingSlots(active, entityClass) > 0) return true;

    setError(
      entityClass === 'mission'
        ? `You already have ${LIMITS.mission} active missions, the most allowed at once. Delete one first.`
        : `You already have ${LIMITS.listing} active listings, the most allowed at once. Delete one first.`,
    );

    return false;
  }

  // ═══════════════════════════════════════════════════════════════════
  // Payload contract (§1)
  // ═══════════════════════════════════════════════════════════════════

  /** Publish a tombstone for one of the caller's own listings and wait for it to come back through the normal receive path (§3.2/§4), same as any other listing mutation. `id` is the `${author}:${dTag}` logical id shown in the store. */
  async function deleteOwnListing(id: string) {
    if (!client) return;

    if (activeWorkflowToken) {
      rejectWhileBusy('delete request');
      return;
    }

    const createdAt = await stampFor(id);

    if (createdAt === null) {
      setError(TIME_UNAVAILABLE);
      return;
    }

    const dTag = id.slice(id.indexOf(':') + 1);
    const marker = client.publishDeletionMarker(
      dTag,
      createdAt,
      [['expiration', String(tombstoneExpiration(LISTING_KIND, createdAt))]],
      LISTING_KIND,
    );

    const own = await client.query(
      { kinds: [LISTING_KIND], ids: [marker.id] },
      { timeoutMs: LISTING_QUERY_TIMEOUT_MS, retries: 1 },
    );

    await ingestRaw(fromQuery(own, 'echo'));
  }

  /** Same as deleteOwnListing, for a Mission's replaceable identity/kind instead of a listing's. */
  async function deleteOwnMission(id: string) {
    if (!client) return;

    if (activeWorkflowToken) {
      rejectWhileBusy('delete request');
      return;
    }

    const createdAt = await stampFor(id);

    if (createdAt === null) {
      setError(TIME_UNAVAILABLE);
      return;
    }

    const dTag = id.slice(id.indexOf(':') + 1);
    const marker = client.publishDeletionMarker(
      dTag,
      createdAt,
      [['expiration', String(tombstoneExpiration(MISSION_KIND, createdAt))]],
      MISSION_KIND,
    );

    const own = await client.query(
      { kinds: [MISSION_KIND], ids: [marker.id] },
      { timeoutMs: MISSION_QUERY_TIMEOUT_MS, retries: 1 },
    );

    await ingestRaw(fromQuery(own, 'echo'));
  }

  /**
   * Fetches the current version of one replaceable resource (author +
   * d-tag) and feeds it through the normal receive pipeline. The kind is
   * derived from the deep link's domain segment.
   */
  async function fetchEntityByDeepLink(link: DeepLink) {
    if (!client) return;

    const isMission = link.domain === 'mission';

    const result = await client.query(
      {
        kinds: [isMission ? MISSION_KIND : LISTING_KIND],
        authors: [link.author],
        '#d': [link.dTag],
        limit: 1,
      },
      {
        timeoutMs: isMission ? MISSION_QUERY_TIMEOUT_MS : LISTING_QUERY_TIMEOUT_MS,
        retries: 1,
      },
    );

    await ingestRaw(fromQuery(result, 'deeplink'));

    // Someone else's listing is cached but not on the map: show it the way a
    // list row does. (The caller's own are drawn, EntityLayer's deepLink finds them.)
    if (!isMission) {
      const record = cachedListings.get(`${link.author}:${link.dTag}`);

      if (record && !get(appStore).listings[record.id]) {
        requestOpen(record, {
          fly: record.content.interactionMode !== 'online' && !!record.location,
          temporary: true,
        });
      }
    }
  }

  async function handleSubmit(payload: HexMenuPayload, action: 'offer' | 'search') {
    if (!client) {
      setError('Not connected yet — try again in a moment.');
      return;
    }

    if (activeWorkflowToken) {
      rejectWhileBusy('submit');
      return;
    }

    const domain = tagValue(payload.tags, 'domain');
    const model = tagValue(payload.tags, 'model');
    const anypay = payload.tags.filter((t) => t[0] === 'anypay').map((t) => t[1]);

    if (!domain) {
      setError('Payload is missing domain.');
      return;
    }

    let content: Record<string, any>;

    try {
      content = JSON.parse(payload.content);
    } catch {
      setError('Payload content is not valid JSON.');
      return;
    }

    const policy = getModelPolicy(model, domain);

    if (!policy) {
      setError(
        model
          ? `No operating-mode policy known for model "${model}".`
          : `Domain "${domain}" requires a model.`,
      );
      return;
    }

    const effectiveModel = model ?? domain;
    const token = beginWorkflow();

    // Everything below depends on the time: without a validated one nothing is searched or published.
    if ((await requireNow()) === null) {
      setError(TIME_UNAVAILABLE);
      return;
    }

    void startTimeDependent();
    void runSweepThrottled();

    if (policy.mode === 'LIVE') {
      const role = action === 'offer' ? 'provider' : 'requester';
      await startLiveSession(role, effectiveModel, content);
    } else if (policy.mode === 'LISTING' && action === 'offer') {
      await publishListing(domain, effectiveModel, anypay, content, policy, token);
    } else {
      await searchListings(effectiveModel, content, policy, token);
    }
  }

  function tagValue(tags: string[][], key: string): string | undefined {
    return tags.find((t) => t[0] === key)?.[1];
  }

  function setError(message: string) {
    console.warn(`[Orchestrator] ${message}`);
    endWorkflow({ lastError: message });
  }

  function extractStartCoordinate(
    location: LocationValue | null | undefined,
  ): { latitude: number; longitude: number } | null {
    if (!location) return null;
    if (location.geometry === 'point') return location.point;
    if (location.geometry === 'route') return location.from;
    return null;
  }

  function isCoordinate(
    value: unknown,
  ): value is { latitude: number; longitude: number } {
    return (
      !!value &&
      typeof (value as any).latitude === 'number' &&
      typeof (value as any).longitude === 'number'
    );
  }

  // ═══════════════════════════════════════════════════════════════════
  // LIVE mode (§2)
  // ═══════════════════════════════════════════════════════════════════

  async function startLiveSession(
    role: 'requester' | 'provider',
    model: string,
    content: Record<string, any>,
  ) {
    if (!client) return;

    const rawLocation = content.location as LocationValue | undefined;

    // A route (pickup + drop-off) is a single unit — the geohash below
    // is derived from `from` alone (discovery only needs a starting
    // point to bucket by), but that must never stand in for `to`: the
    // full route is what gets published (publishLiveClaim spreads
    // `session.content`, `location` included, into the event body
    // verbatim) and what the driver's UI/globe rendering needs later.
    // Fail here rather than silently publishing (or letting a driver
    // accept) a ride with a missing drop-off.
    if (
      rawLocation?.geometry === 'route' &&
      (!isCoordinate(rawLocation.from) || !isCoordinate(rawLocation.to))
    ) {
      setError('LIVE ride requests require a complete pickup and drop-off.');
      return;
    }

    const location = extractStartCoordinate(rawLocation);

    if (!location) {
      setError('LIVE requires a location.');
      return;
    }

    const geohash = encode(
      location.latitude,
      location.longitude,
      LIVE_G6_PRECISION,
    );

    const dTag = `live-${role}-${crypto.randomUUID()}`;

    const session: LiveSessionInternal = {
      role,
      model,
      dTag,
      content,
      location,
      geohash,
      expandLevel: 0,
      expiresAt: 0,
      status: 'searching',
      seenCounterpartAuthors: new Set(),
      candidateQueue: [],
      currentOffer: null,
      awaitingConfirmation: false,
    };

    liveSession = session;

    appStore.update((s) => ({
      ...s,
      live: toLiveRecord(session),
    }));

    const published = await publishLiveClaim(session);

    if (liveSession !== session) return;

    if (!published) {
      endLiveSession(session, 'expired');
      return;
    }

    scheduleLiveHeartbeat(session);
    startLiveDiscovery(session);
    startLiveExpansionTimer(session);

    if (role === 'requester') {
      startLiveDmListener(session);
    }
  }

  async function publishLiveClaim(
    session: LiveSessionInternal,
  ): Promise<boolean> {
    if (!client) return false;

    const now = await publishTime();
    if (now === null) return false;

    const createdAt = Math.max(now, (liveLastCreatedAt.get(session.dTag) ?? 0) + 1);
    liveLastCreatedAt.set(session.dTag, createdAt);

    const expiresAt = liveExpiration(createdAt);

    const counterKind =
      session.role === 'requester' ? 'need' : 'offer';

    const body = JSON.stringify({
      ...session.content,
      status: session.status,
      winnerPubkey: session.peerPubkey ?? null,
    });

    const result = await client.publishReplaceableWithVerify({
      dTag: session.dTag,
      kind: LIVE_KIND,
      tags: [
        ['t', `${counterKind}-${session.model}`],
        ['g', session.geohash],
        ['expiration', String(expiresAt)],
      ],
      content: body,
      createdAt,
      verifyFilter: {
        kinds: [LIVE_KIND],
        authors: [client.pubkey],
        '#d': [session.dTag],
      },
      query: {
        timeoutMs: 8000,
        retries: 1,
      },
    });

    if (result.status === 'failed') return false;

    session.expiresAt = expiresAt;
    return true;
  }

  function scheduleLiveHeartbeat(session: LiveSessionInternal) {
    const now = nowSecs();

    const delayMs = Math.max(
      1000,
      (session.expiresAt - LIVE_HEARTBEAT_LEAD_SECS - now) * 1000,
    );

    session.heartbeatTimer = setTimeout(async () => {
      if (
        liveSession !== session ||
        session.status !== 'searching'
      ) {
        return;
      }

      const ok = await publishLiveClaim(session);

      if (liveSession !== session) return;

      if (!ok) {
        endLiveSession(session, 'expired');
        return;
      }

      scheduleLiveHeartbeat(session);
    }, delayMs);
  }

  function startLiveDiscovery(session: LiveSessionInternal) {
    if (!client) return;

    const counterTag =
      `${session.role === 'requester' ? 'offer' : 'need'}-${session.model}`;

    const filter = buildFilter({
      kinds: [LIVE_KIND],
      tags: {
        t: [counterTag],
        g: [session.geohash],
      },
    });

    session.discoverySub = client.subscribe(
      `live-disc-${session.dTag}`,
      filter,
      (raw, relay) => {
        void ingestRaw([{ raw, relay, source: 'subscription' }], {
          live: ({ event }) => handleLiveCandidate(session, event),
        });
      },
    );
  }

  function dTagOf(event: NostrEvent): string | undefined {
    return event.tags.find((t) => t[0] === 'd')?.[1];
  }

  function handleLiveCandidate(
    session: LiveSessionInternal,
    event: NostrEvent,
  ) {
    if (
      liveSession !== session ||
      session.status !== 'searching'
    ) {
      return;
    }

    let body: any;

    try {
      body = JSON.parse(event.content);
    } catch {
      return;
    }

    // The one moment this matters: the very first counterpart either
    // side ever sees. From here on seenCounterpartAuthors only grows, so
    // this can only be true once per session — restarting the timer here
    // (not just branching inside a timer that's been running since
    // session start) is what makes "wait the full no-match cadence"
    // actually count from the moment there's something to wait on.
    const isFirstSighting = session.seenCounterpartAuthors.size === 0;
    session.seenCounterpartAuthors.add(event.pubkey);
    if (isFirstSighting) {
      restartLiveExpansionTimer(session, LIVE_EXPAND_NOMATCH_INTERVAL_MS);
    }

    // Rider side: this function DOES get called for driver claims too —
    // the rider's own discoverySub is subscribed to offer-<model> events
    // (see startLiveDiscovery's counterTag), that's exactly how
    // seenCounterpartAuthors (above) gets populated for a rider: raw
    // "how many drivers are out there" presence, used only by the
    // expansion timers. It never goes further than that — never inspects
    // an individual driver claim's identity/content, never learns who
    // specifically has (or hasn't) looked at its request. A rider only
    // ever finds out about an actual match via startLiveDmListener's
    // "accept" DM, handled separately.
    if (session.role === 'requester') {
      return;
    }

    // ── Driver (provider) side ──────────────────────────────────────
    if (body?.status === 'matched') {
      // A rider we'd discovered (queued, currently offered, or already
      // accepted-and-awaiting-confirmation) has republished as matched.
      if (body?.winnerPubkey === client?.pubkey) {
        // We won the race for this rider.
        session.peerPubkey = event.pubkey;
        endLiveSession(session, 'matched');
      } else {
        // Some other driver won it first — an internal matching outcome,
        // never surfaced to the rider. Drop it from our queue/offer (if
        // present) and move on to the next candidate, if any.
        dropLiveCandidate(session, event.pubkey);
      }
      return;
    }

    // A rider's active request always carries status:'searching' (see
    // publishLiveClaim — it publishes session.status verbatim, and
    // 'searching' is the only non-terminal value LiveSessionInternal.status
    // has). Anything else here is a terminal republish we don't otherwise
    // recognize — ignore it rather than treat it as a fresh candidate.
    if (body?.status && body.status !== 'searching') return;

    // Ignore duplicate re-announcements of a rider we already know about
    // (e.g. their own heartbeat republish) — not a new candidate.
    if (session.currentOffer?.pubkey === event.pubkey) return;
    if (session.candidateQueue.some((c) => c.pubkey === event.pubkey)) return;

    const requestId = dTagOf(event);
    if (!requestId) return;

    const candidateLocation = body?.location as LocationValue | undefined;
    if (
      candidateLocation?.geometry === 'route' &&
      (!isCoordinate(candidateLocation.from) || !isCoordinate(candidateLocation.to))
    ) {
      // Malformed/incomplete route — never present this as an offer.
      return;
    }

    const candidate = { pubkey: event.pubkey, requestId, content: body };

    if (session.currentOffer || session.awaitingConfirmation) {
      // Already deciding on (or awaiting confirmation for) another
      // rider — this one waits its turn, FCFS.
      session.candidateQueue.push(candidate);
      return;
    }

    session.currentOffer = candidate;
    syncLiveStore(session);
  }

  /** Removes a rider from the driver's queue/current offer once it's known to be no longer viable (either because another driver won it, or — future-proofing — any other reason a candidate stops being valid). If it was the one currently up for decision, the next queued candidate (if any) takes its place. Purely local bookkeeping — never sends anything to the rider. */
  function dropLiveCandidate(session: LiveSessionInternal, pubkey: string) {
    session.candidateQueue = session.candidateQueue.filter((c) => c.pubkey !== pubkey);

    if (session.currentOffer?.pubkey === pubkey) {
      session.currentOffer = null;
      session.awaitingConfirmation = false;
      advanceLiveQueue(session);
    }
  }

  /** Driver clicks Accept on the currently offered rider — sends the same "accept" DM the old auto-accept path used to send to everyone, but now only for the one candidate a human actually chose. */
  function acceptLiveOffer() {
    const session = liveSession;

    if (
      !session ||
      session.role !== 'provider' ||
      !session.currentOffer ||
      session.awaitingConfirmation
    ) {
      return;
    }

    const offer = session.currentOffer;
    session.awaitingConfirmation = true;
    syncLiveStore(session);

    void (async () => {
      const createdAt = await publishTime();

      if (createdAt === null || !client) {
        // Without a checked time nothing is sent; the driver can accept again.
        session.awaitingConfirmation = false;
        syncLiveStore(session);
        return;
      }

      client.sendEncrypted(
        offer.pubkey,
        JSON.stringify({
          type: 'accept',
          requestId: offer.requestId,
        }),
        createdAt,
        [['expiration', String(liveExpiration(createdAt))]],
      );
    })();
  }

  /** Driver clicks Decline on the currently offered rider — a purely local matching step (§ spec: never an event shown to the rider). Immediately presents the next queued rider, if any. */
  function rejectLiveOffer() {
    const session = liveSession;

    if (
      !session ||
      session.role !== 'provider' ||
      !session.currentOffer ||
      session.awaitingConfirmation
    ) {
      return;
    }

    session.currentOffer = null;
    advanceLiveQueue(session);
  }

  function advanceLiveQueue(session: LiveSessionInternal) {
    session.currentOffer = session.candidateQueue.shift() ?? null;
    syncLiveStore(session);
  }

  /** Pushes the current session state into the Store — the one place toLiveRecord() is actually applied, so every driver/rider-facing update (new offer, queue advance, confirmation flag) goes through the same projection. */
  function syncLiveStore(session: LiveSessionInternal) {
    if (liveSession !== session) return;

    appStore.update((s) => ({
      ...s,
      live: toLiveRecord(session),
    }));
  }

  function startLiveDmListener(session: LiveSessionInternal) {
    if (!client) return;

    // Two minutes back from the validated time: absorbs clock skew between the two phones.
    const since = nowSecs() - 120;

    const filter = buildFilter({
      kinds: [DEFAULT_ENCRYPTED_KIND],
      tags: { p: [client.pubkey] },
      since,
    });

    session.dmSub = client.subscribe(
      `live-dm-${session.dTag}`,
      filter,
      (raw, relay) => {
        void ingestRaw([{ raw, relay, source: 'subscription' }], {
          message: ({ event, message }) => {
            if (liveSession !== session || session.status !== 'searching') return;
            if (message.type !== 'accept' || message.requestId !== session.dTag) return;

            session.peerPubkey = event.pubkey;
            confirmLiveMatch(session);
          },
        });
      },
    );
  }

  async function confirmLiveMatch(session: LiveSessionInternal) {
    session.status = 'matched';

    clearLiveTimers(session);
    session.discoverySub?.close();
    session.dmSub?.close();

    await publishLiveClaim(session);

    if (liveSession === session) {
      endWorkflow({
        live: toLiveRecord(session),
      });
    }
  }

  /**
   * Starts (or restarts) the expansion timer at the given cadence,
   * replacing whatever was ticking before. This — not just branching on
   * seenCounterpartAuthors.size inside a fixed-period timer — is what
   * makes the "how long to wait before widening" period actually start
   * counting from the moment that matters, rather than from session
   * start. Called once at session start (empty cadence) and exactly once
   * more, from handleLiveCandidate, the instant the first counterpart is
   * seen (no-match cadence) — see the isFirstSighting check there.
   */
  function restartLiveExpansionTimer(
    session: LiveSessionInternal,
    intervalMs: number,
  ) {
    if (session.expandTimer) {
      clearInterval(session.expandTimer);
    }

    session.expandTimer = setInterval(() => {
      if (liveSession !== session || session.status !== 'searching') return;
      tickExpansion(session);
    }, intervalMs);
  }

  function startLiveExpansionTimer(session: LiveSessionInternal) {
    restartLiveExpansionTimer(session, LIVE_EXPAND_EMPTY_INTERVAL_MS);
  }

  function tickExpansion(session: LiveSessionInternal) {
    if (session.expandLevel >= LIVE_MAX_EXPAND_LEVEL) return;
    expandLiveScope(session);
  }

  function expandLiveScope(session: LiveSessionInternal) {
    session.expandLevel =
      (session.expandLevel + 1) as 1 | 2 | 3;

    const cells =
      session.expandLevel === 1
        ? cells3x3(session.geohash)
        : session.expandLevel === 2
          ? cells5x5(session.geohash)
          : cellsInParent(session.geohash);

    const counterTag =
      `${session.role === 'requester' ? 'offer' : 'need'}-${session.model}`;

    session.discoverySub?.update(
      buildFilter({
        kinds: [LIVE_KIND],
        tags: {
          t: [counterTag],
          g: cells,
        },
      }),
    );

    if (session.expandLevel >= LIVE_MAX_EXPAND_LEVEL) {
      if (session.expandTimer) {
        clearInterval(session.expandTimer);
      }

      session.expandTimer = undefined;

      session.finalGraceTimer = setTimeout(() => {
        if (
          liveSession === session &&
          session.status === 'searching'
        ) {
          endLiveSession(session, 'expired');
        }
      }, LIVE_EXPAND_NOMATCH_INTERVAL_MS);
    }
  }

  function clearLiveTimers(session: LiveSessionInternal) {
    if (session.heartbeatTimer) {
      clearTimeout(session.heartbeatTimer);
    }

    if (session.expandTimer) {
      clearInterval(session.expandTimer);
    }

    if (session.finalGraceTimer) {
      clearTimeout(session.finalGraceTimer);
    }
  }

  function endLiveSession(
    session: LiveSessionInternal,
    finalStatus: 'matched' | 'expired' | 'cancelled',
  ) {
    if (liveSession !== session) return;

    session.status = finalStatus;

    // The queue and the "awaiting a decision" flag stop mattering once
    // the session is over either way. currentOffer is different: on a
    // won match, it *is* the matched ride (pickup/drop, category,
    // description) — the driver's matched UI reads it from there, so it
    // must survive past this point. Only expired/cancelled sessions
    // clear it too (there's no ride to show).
    session.candidateQueue = [];
    session.awaitingConfirmation = false;
    if (finalStatus !== 'matched') {
      session.currentOffer = null;
    }

    clearLiveTimers(session);
    session.discoverySub?.close();
    session.dmSub?.close();

    endWorkflow({
      live: toLiveRecord(session),
    });
  }

  function cancelActiveLiveSession() {
    if (!liveSession) return;

    const session = liveSession;

    clearLiveTimers(session);
    session.discoverySub?.close();
    session.dmSub?.close();

    liveSession = null;

    appStore.update((s) => ({
      ...s,
      live: null,
    }));
  }

  /**
   * Dismisses a session that has already reached a terminal status
   * (matched or expired) — the "Done" button on the matched/expired UI.
   * Different from cancelActiveLiveSession: that one stops a session
   * that's still running (searching); this one just clears one that's
   * already finished, since endLiveSession() itself never nulls out
   * `liveSession`/`live` — a finished session stays visible until the
   * person dismisses it. No-op while a session is still 'searching', so
   * it can never be used to cut a running one short.
   */
  function clearLiveSession() {
    if (!liveSession || liveSession.status === 'searching') return;

    liveSession = null;

    appStore.update((s) => ({
      ...s,
      live: null,
    }));
  }

  function toLiveRecord(
    session: LiveSessionInternal,
  ): LiveRecord {
    return {
      kind: 'live',
      id: session.dTag,
      role: session.role,
      model: session.model,
      status: session.status,
      peerPubkey: session.peerPubkey,
      location: session.location,
      content: session.content,
      // Driver-only, and only ever non-null on a provider session (a
      // requester's session never touches currentOffer) — this can never
      // surface as rider-facing UI state, by construction rather than by
      // convention at the call site.
      offer:
        session.role === 'provider' && session.currentOffer
          ? {
              requestId: session.currentOffer.requestId,
              content: session.currentOffer.content,
            }
          : null,
      awaitingConfirmation:
        session.role === 'provider' ? session.awaitingConfirmation : false,
    };
  }

  // ═══════════════════════════════════════════════════════════════════
  // LISTING mode (§3)
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Stable string form of a JSON value: object keys sorted recursively and
   * strings trimmed, so two payloads with the same attributes compare equal
   * regardless of key order or stray whitespace.
   */
  function canonicalize(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;

    if (typeof value === 'string') return JSON.stringify(value.trim());

    if (value && typeof value === 'object') {
      const obj = value as Record<string, unknown>;

      return `{${Object.keys(obj)
        .filter((k) => obj[k] !== undefined)
        .sort()
        .map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k])}`)
        .join(',')}}`;
    }

    return JSON.stringify(value) ?? 'null';
  }

  /**
   * Is there already a live listing of ours with these exact attributes?
   *
   * HexMenu deliberately keeps its selections after submit, so the same
   * offer can be sent again and again — every send would otherwise become
   * its own listing (fresh dTag each time). Only *completed* publishes can
   * match here: a second submit while the first is still running never gets
   * this far (single-workflow lock), and a finished one has been persisted
   * before endWorkflow() (persist → store contract).
   *
   * Looks at IndexedDB as well as the store: searchListings() wipes
   * `$appStore.listings`, but persistence keeps our own records. Deleted
   * (tombstoned) and expired listings don't count, so re-offering after a
   * delete works. The anypay options are not on ListingRecord and therefore
   * not part of the comparison.
   */
  async function findOwnDuplicateListing(
    domain: string,
    model: string,
    content: Record<string, any>,
  ): Promise<ListingRecord | null> {
    if (!client) return null;

    const own = client.pubkey;
    const now = nowSecs();
    const fingerprint = canonicalize(content);

    let persisted: ListingRecord[] = [];

    try {
      persisted = await loadAllListings();
    } catch {
      // Persistence unreadable — fall back to what's in the store rather than blocking the offer.
    }

    const candidates = [...Object.values(get(appStore).listings), ...persisted];

    return (
      candidates.find(
        (r) =>
          r.author === own &&
          r.expiresAt > now &&
          r.domain === domain &&
          r.model === model &&
          canonicalize(r.content) === fingerprint,
      ) ?? null
    );
  }

  async function publishListing(
    domain: string,
    model: string,
    anypay: string[],
    content: Record<string, any>,
    policy: ListingModelPolicy,
    token: symbol,
  ) {
    if (!client) return;

    const categoryIds = categoryIdsOf(content);

    if (categoryIds.length === 0) {
      setError('A category is required.');
      return;
    }

    const interactionMode = content.interactionMode;

    if (!isInteractionMode(interactionMode)) {
      setError('Choose how people can take part: in person, online or both.');
      return;
    }

    const createdAt = await publishTime();

    if (activeWorkflowToken !== token) return;

    if (createdAt === null) {
      setError(TIME_UNAVAILABLE);
      return;
    }

    // A date a model keeps its listing for is the local time of the place the
    // publisher chose, stored with that zone's offset to UTC (2027-01-15T18:00:00+01:00),
    // so that every receiver reads the same instant and can check the expiration exactly.
    const publishedContent: Record<string, any> = { ...content };

    if (policy.referenceField) {
      const typed = content[policy.referenceField];

      if (typeof typed === 'string' && typed !== '') {
        const timeZone = typeof content.timeZone === 'string' && content.timeZone ? content.timeZone : deviceTimeZone();
        const zoned = zonedFromLocalDateTime(typed, timeZone);

        if (!zoned) {
          setError(`That date and time does not exist in the time zone ${timeZone}. Choose another time or time zone.`);
          return;
        }

        publishedContent[policy.referenceField] = zoned;
        publishedContent.timeZone = timeZone;
      }
    }

    const expiration = listingExpiration(policy, publishedContent, createdAt);

    if (expiration.ok === false) {
      setError(
        expiration.error === 'reference_in_past'
          ? 'That date is already in the past.'
          : expiration.error === 'reference_too_far'
            ? `This can only be published up to ${policy.maxLeadDays} day(s) in advance.`
            : 'That date could not be read.',
      );
      return;
    }

    const expiresAt = expiration.expiresAt;

    if (!(await checkPublishLimit('listing'))) return;

    if (activeWorkflowToken !== token) return;

    // Same offer already published and synced? Then don't publish it again.
    const duplicate = await findOwnDuplicateListing(domain, model, publishedContent);

    if (activeWorkflowToken !== token) return;

    if (duplicate) {
      setError('You already published this offer.');
      return;
    }

    const location = extractStartCoordinate(
      content.location as LocationValue | undefined,
    );

    // Findable by the on-site search (`listing-<model>` + geohash) unless it
    // is online only; findable by the online search (`listing-online-<model>`)
    // unless it is in person only. A `both` listing is findable by both.
    const onSite = interactionMode !== 'online';
    const online = interactionMode !== 'in_person';

    if (onSite && !location) {
      setError('A location is required.');
      return;
    }

    const tags: string[][] = [
      ['domain', domain],
      ['model', model],
      ['expiration', String(expiresAt)],
      ...anypay.map((id) => ['anypay', id]),
    ];

    // Category tags let the relay filter a search down to the chosen
    // categories; the category itself stays part of the JSON content.
    tags.push(...categoryIds.map((id) => ['c', id]));

    if (onSite) {
      tags.push(['t', `listing-${model}`]);
    }

    if (online) {
      tags.push(['t', `listing-online-${model}`]);
    }

    if (onSite && location) {
      const g5 = encode(
        location.latitude,
        location.longitude,
        LISTING_SEARCH_PRECISION_INITIAL,
      );

      tags.push(
        ['g', g5],
        ['g', g5.slice(0, 4)],
      );
    }

    const dTag =
      `listing-${crypto.randomUUID()}`;

    const result =
      await client.publishReplaceableWithVerify({
        dTag,
        kind: LISTING_KIND,
        tags,
        content: JSON.stringify(publishedContent),
        createdAt,
        verifyFilter: {
          kinds: [LISTING_KIND],
          authors: [client.pubkey],
          '#d': [dTag],
        },
        query: {
          timeoutMs: LISTING_QUERY_TIMEOUT_MS,
          retries: 1,
        },
      });

    if (activeWorkflowToken !== token) return;

    if (result.status === 'failed') {
      setError(
        'Failed to publish — no relay confirmed it.',
      );
      return;
    }

    const own = await client.query(
      {
        kinds: [LISTING_KIND],
        authors: [client.pubkey],
        '#d': [dTag],
      },
      {
        timeoutMs: LISTING_QUERY_TIMEOUT_MS,
        retries: 1,
      },
    );

    if (activeWorkflowToken !== token) return;

    await ingestRaw(fromQuery(own, 'echo'));

    if (activeWorkflowToken !== token) return;

    endWorkflow();

    // Show the person what they just published: fly to it if it has a place
    // (an online-only listing has none), and open its details.
    const published = cachedListings.get(`${client.pubkey}:${dTag}`);

    if (published) {
      requestOpen(published, {
        fly: interactionMode !== 'online' && !!published.location,
        temporary: false,
      });
    }
  }

  // ═══════════════════════════════════════════════════════════════════
  // LISTING search — snapshots over the local cache
  // ═══════════════════════════════════════════════════════════════════

  /** The validated time as of the last `requireNow()`. Only called inside work that started with one. */
  function nowSecs(): number {
    if (!workTime) throw new Error('nowSecs() called before a validated time was obtained');

    return workTime.secs + Math.floor((performance.now() - workTime.perf) / 1000);
  }

  /** The oldest `created_at` a live listing can have: the rules (SharedValidationRules.ts) let nothing live longer than ABSOLUTE_MAX_VALIDITY_DAYS after its `created_at`. */
  function horizonSecs(): number {
    return nowSecs() - ABSOLUTE_MAX_VALIDITY_DAYS * 86400;
  }

  function ownPubkey(): string {
    return client?.pubkey ?? '';
  }

  /** The area a search segment covers: the online search is one area, the map search one geohash cell per scope. */
  function areaKey(s: ListingSearchSession, scope: 'nearby' | 'wider' = s.scope): string {
    if (s.mode === 'online') return 'online';
    return scope === 'nearby' ? `g5:${s.cell5}` : `g4:${s.cell4}`;
  }

  function segmentKey(s: ListingSearchSession, scope: 'nearby' | 'wider' = s.scope): string {
    return [s.model, [...s.categoryIds].sort().join(','), areaKey(s, scope)].join('|');
  }

  /** What is loaded completely for the segment the list looks at. Loading the wider cell also loads everything inside the nearby cell, so nearby inherits it. */
  function coverageOf(s: ListingSearchSession): Interval[] {
    const own = coverage[segmentKey(s)] ?? [];

    if (s.mode === 'map' && s.scope === 'nearby') {
      return unionIntervals(own, coverage[segmentKey(s, 'wider')] ?? []);
    }

    return own;
  }

  function addCoverage(s: ListingSearchSession, from: number, to: number) {
    const key = segmentKey(s);

    coverage = { ...coverage, [key]: addInterval(coverage[key] ?? [], from, to) };

    void saveCoverageSegment(key, coverage[key], horizonSecs());
  }

  function areaLabelOf(s: ListingSearchSession): string {
    if (s.mode === 'online') return 'Online · worldwide';
    return s.scope === 'nearby' ? 'Nearby · ~5 km' : 'Wider area · ~40 km';
  }

  /** Whether a (cached) listing belongs to the list the session currently shows. */
  function matchesSession(record: ListingRecord, s: ListingSearchSession): boolean {
    if (record.model !== s.model) return false;

    const categories = categoryIdsOf(record.content);

    if (!categories.some((id) => s.categoryIds.includes(id))) return false;

    const mode = record.content.interactionMode;

    if (s.mode === 'online') {
      return mode === 'online' || mode === 'both';
    }

    if ((mode !== 'in_person' && mode !== 'both') || !record.location) return false;

    const precision = s.scope === 'nearby' ? 5 : 4;
    const cell = encode(record.location.latitude, record.location.longitude, precision);

    return cell === (s.scope === 'nearby' ? s.cell5 : s.cell4);
  }

  /** Fills the list from the cache and redraws the map to the caller's own listings plus (map search) the matching ones. */
  function rebuildListingView(s: ListingSearchSession) {
    const now = nowSecs();

    s.viewIds = new Set();

    for (const record of cachedListings.values()) {
      if (
        record.expiresAt > now &&
        matchesSession(record, s)
      ) {
        s.viewIds.add(record.id);
      }
    }

    const drawn: Record<string, ListingRecord> = {};

    for (const record of cachedListings.values()) {
      if (record.author === ownPubkey()) drawn[record.id] = record;
    }

    if (s.mode === 'map') {
      for (const id of s.viewIds) {
        drawn[id] = cachedListings.get(id)!;
      }
    }

    appStore.update((st) => ({ ...st, listings: drawn }));
  }

  function publishListingView() {
    const s = listingSession;

    if (!s) {
      appStore.update((st) => (st.listingView ? { ...st, listingView: null } : st));
      return;
    }

    const covered = coverageOf(s);
    const gaps = findGaps(covered, horizonSecs());
    const records = [...s.viewIds]
      .map((id) => cachedListings.get(id))
      .filter((r): r is ListingRecord => !!r);
    const fetched = s.fetched[areaKey(s)];

    appStore.update((st) => ({
      ...st,
      listingView: {
        mode: s.mode,
        areaLabel: areaLabelOf(s),
        updatedAt: fetched?.at ?? null,
        complete: fetched ? true : null,
        rows: buildListingRows(records, gaps),
        canWiden: s.mode === 'map' && s.scope === 'nearby' && covered.length > 0 && gaps.length === 0,
        canNarrow: s.mode === 'map' && s.scope === 'wider',
      },
    }));
  }

  // Events of one page arrive one by one: publish the list once per tick.
  let listingViewScheduled = false;

  function scheduleListingViewPublish() {
    if (listingViewScheduled || !listingSession) return;

    listingViewScheduled = true;

    queueMicrotask(() => {
      listingViewScheduled = false;
      publishListingView();
    });
  }

  /** The relay-side filter of one search segment — the only place a listing search decides what to ask the relays. */
  function listingSegmentFilter(s: ListingSearchSession): NostrFilter {
    if (s.mode === 'online') {
      return buildFilter({
        kinds: [LISTING_KIND],
        tags: { t: [`listing-online-${s.model}`], c: s.categoryIds },
      });
    }

    return buildFilter({
      kinds: [LISTING_KIND],
      tags: {
        t: [`listing-${s.model}`],
        g: [s.scope === 'nearby' ? s.cell5 : s.cell4],
        c: s.categoryIds,
      },
    });
  }

  interface ListingFetchOutcome {
    /** Relays that answered completely. */
    answered: number;
  }

  /**
   * Loads one page — the newest `LISTING_PAGE_LIMIT` per relay — of the
   * time between `since` and `until` (omitted = up to now) from every
   * connected relay in parallel, records what that proves as covered, and
   * asks for the tombstones of whatever the list shows that wasn't asked
   * about yet. Returns null if the workflow was aborted meanwhile.
   */
  async function fetchListingPage(
    s: ListingSearchSession,
    token: symbol,
    since: number,
    until: number | undefined,
  ): Promise<ListingFetchOutcome | null> {
    if (!client) return null;

    const relays = client.getConnectedRelayUrls();
    const fetchedAt = nowSecs();
    const floor = Math.max(since, horizonSecs());
    const base = listingSegmentFilter(s);

    const runs = await Promise.all(
      relays.map((url) =>
        runRelayPages(
          relayPage(url, LISTING_QUERY_TIMEOUT_MS),
          base,
          {
            since: floor,
            until,
            limit: LISTING_PAGE_LIMIT,
            maxPages: 1,
            confirmShortPages: true,
            shouldStop: () => activeWorkflowToken !== token,
          },
        ),
      ),
    );

    if (activeWorkflowToken !== token) return null;

    const claim = combineClaims(runs.map((run) => claimFromRun(run, floor, until, fetchedAt)));

    if (claim) addCoverage(s, claim[0], claim[1]);

    const answered = runs.filter((run) => run.complete).length;

    // Only the newest page counts as "loaded", and only if enough relays answered it. Gap fetches never touch the entry.
    if (until === undefined && answered >= MIN_COMPLETE_RELAYS) {
      s.fetched[areaKey(s)] = { at: nowSecs() * 1000 };
    }

    await checkNewTombstones(s, token);

    if (activeWorkflowToken !== token) return null;

    publishListingView();

    return { answered };
  }

  /** Message for the status pill when no relay answered. Relays that stay silent while another one answers are not worth a message: they mirror the same data. */
  function fetchStatusPatch(outcome: ListingFetchOutcome): Partial<AppState> {
    if (outcome.answered === 0) {
      return { lastError: "Couldn't reach any relay — try again." };
    }

    return {};
  }

  /**
   * Asks every connected relay which of these listings have been deleted and applies what it hears.
   * Returns the ids of the listings whose question enough relays answered completely; the rest stays open.
   */
  async function fetchTombstonesFor(records: ListingRecord[], token: symbol | null): Promise<Set<string>> {
    const answeredIds = new Set<string>();

    if (!client || records.length === 0) return answeredIds;

    const blocks = tombstoneBlocks(
      records.map((r) => ({ id: r.id, author: r.author, dTag: r.dTag })),
      {
        kind: LISTING_KIND,
        deletionTag: DELETION_TAG_VALUE,
        blockSize: LISTING_TOMBSTONE_BLOCK,
      },
    );
    const since = horizonSecs();

    const perRelay = await Promise.all(
      client.getConnectedRelayUrls().map(async (url) => {
        const answered = blocks.map(() => false);

        for (let b = 0; b < blocks.length; b++) {
          const run = await runRelayPages(
            relayPage(url, LISTING_QUERY_TIMEOUT_MS),
            blocks[b].filter,
            {
              since,
              limit: LISTING_PAGE_LIMIT,
              maxPages: Infinity,
              shouldStop: () => destroyed || (token !== null && activeWorkflowToken !== token),
            },
          );

          answered[b] = run.complete;

          // A relay that fails once is not asked the remaining blocks: one timeout, not one per block.
          if (!run.complete) break;
        }

        return answered;
      }),
    );

    blocks.forEach((block, b) => {
      if (perRelay.filter((answered) => answered[b]).length < MIN_COMPLETE_RELAYS) return;

      for (const key of block.keys) answeredIds.add(key.id);
    });

    return answeredIds;
  }

  /** Tombstone check for what the list shows — only the listings that came in since the last check, never the whole list again. */
  async function checkNewTombstones(s: ListingSearchSession, token: symbol) {
    const pending: ListingRecord[] = [];

    for (const id of s.viewIds) {
      if (s.checked.has(id)) continue;

      const record = cachedListings.get(id);

      if (record) pending.push(record);
    }

    // Only what was answered counts as checked; the rest is asked again on the next fetch.
    for (const id of await fetchTombstonesFor(pending, token)) s.checked.add(id);
  }

  /** On every relay connect: which of the caller's own listings have been deleted (e.g. from another device)? */
  async function checkOwnTombstonesOnRelay(url: string) {
    if (!client) return;
    if ((await requireNow()) === null) return;

    await runRelayPages(
      relayPage(url, LISTING_QUERY_TIMEOUT_MS),
      buildFilter({
        kinds: [LISTING_KIND],
        authors: [client.pubkey],
        tags: { t: [DELETION_TAG_VALUE] },
      }),
      {
        since: horizonSecs(),
        limit: LISTING_PAGE_LIMIT,
        maxPages: Infinity,
        shouldStop: () => destroyed,
      },
    );
  }

  async function searchListings(
    model: string,
    content: Record<string, any>,
    _policy: ListingModelPolicy,
    token: symbol,
  ) {
    if (!client) return;

    // How the searcher wants to take part. A `both` listing matches either answer.
    const interactionMode = content.interactionMode;

    if (interactionMode !== 'in_person' && interactionMode !== 'online') {
      setError('Choose how you want to take part: in person or online.');
      return;
    }

    const categoryIds = categoryIdsOf(content);

    if (categoryIds.length === 0) {
      setError('A category is required.');
      return;
    }

    let cell5 = '';

    if (interactionMode === 'in_person') {
      const location = extractStartCoordinate(
        content.location as LocationValue | undefined,
      );

      if (!location) {
        setError('Listing search requires a location.');
        return;
      }

      cell5 = encode(
        location.latitude,
        location.longitude,
        LISTING_SEARCH_PRECISION_INITIAL,
      );
    }

    closeListingSession();

    const session: ListingSearchSession = {
      mode: interactionMode === 'online' ? 'online' : 'map',
      model,
      categoryIds,
      scope: 'nearby',
      cell5,
      cell4: cell5.slice(0, 4),
      viewIds: new Set(),
      checked: new Set(),
      fetched: {},
    };

    listingSession = session;
    listingWorkflowToken = token;

    // The cache answers first: what is already known is on screen at once.
    rebuildListingView(session);
    publishListingView();

    const outcome = await fetchListingPage(session, token, horizonSecs(), undefined);

    if (outcome === null) return;

    endWorkflow(fetchStatusPatch(outcome));
  }

  /** The list's button for one gap: load the newest page of exactly that stretch of time. */
  async function loadListingGap(lo: number, hi: number) {
    const session = listingSession;

    if (!client || !session) return;

    if (activeWorkflowToken) {
      rejectWhileBusy('load request');
      return;
    }

    const token = beginWorkflow();

    listingWorkflowToken = token;

    if ((await requireNow()) === null) {
      setError(TIME_UNAVAILABLE);
      return;
    }

    const outcome = await fetchListingPage(session, token, lo, hi);

    if (outcome === null) return;

    endWorkflow(fetchStatusPatch(outcome));
  }

  /** Map search: look at the wider cell, or back at the nearby one. */
  async function switchListingScope(scope: 'nearby' | 'wider') {
    const session = listingSession;

    if (!client || !session || session.mode !== 'map' || session.scope === scope) return;

    if (activeWorkflowToken) {
      rejectWhileBusy('area change');
      return;
    }

    const token = beginWorkflow();

    listingWorkflowToken = token;

    if ((await requireNow()) === null) {
      setError(TIME_UNAVAILABLE);
      return;
    }

    session.scope = scope;

    rebuildListingView(session);
    publishListingView();

    // An area looked at for the first time in this search gets its newest page.
    if (!session.fetched[areaKey(session)]) {
      const outcome = await fetchListingPage(session, token, horizonSecs(), undefined);

      if (outcome === null) return;

      endWorkflow(fetchStatusPatch(outcome));
      return;
    }

    endWorkflow();
  }

  /** Ends the search session: the list closes. Markers of a map search stay until the next search; a temporary marker goes with it. */
  function closeListingSession() {
    listingSession = null;
    listingWorkflowToken = null;

    appStore.update((st) => ({
      ...st,
      listingView: null,
      openRequest: st.openRequest?.temporary ? null : st.openRequest,
    }));
  }

  /** The list's ✕: stops the search still loading into it, then closes it. */
  function closeListingList() {
    if (listingWorkflowToken && activeWorkflowToken === listingWorkflowToken) {
      activeWorkflowToken = null;

      appStore.update((st) => ({ ...st, inFlight: false, lastError: null }));
    }

    closeListingSession();
  }

  function requestOpen(
    record: ListingRecord | MissionRecord,
    how: { fly: boolean; temporary: boolean },
  ) {
    appStore.update((st) => ({
      ...st,
      openRequest: {
        record,
        fly: how.fly,
        temporary: how.temporary,
        nonce: ++openNonce,
      },
    }));
  }

  /** A row of the list was clicked: show the listing — and fly to it if it has a place. A listing that is not on the map gets a marker that lives as long as its panel. */
  function openFromList(id: string) {
    const record = cachedListings.get(id);

    if (!record) return;

    requestOpen(record, {
      fly: record.content.interactionMode !== 'online' && !!record.location,
      temporary: !get(appStore).listings[id],
    });
  }

  // ═══════════════════════════════════════════════════════════════════
  // LISTING receive path
  // ═══════════════════════════════════════════════════════════════════

  /** Removes a listing everywhere it lives in memory: cache, list, map. Persistence is the caller's business. */
  function forgetListing(id: string) {
    cachedListings.delete(id);
    listingSession?.viewIds.delete(id);
    removeListingFromStore(id);
    scheduleListingViewPublish();
  }

  /**
   * Deletes everything expired from the database (dbSweep.ts), then drops
   * the deleted listings and missions from memory as well. The database is
   * cleaned first, so memory never shows less than the database still holds.
   */
  const SWEEP_MIN_GAP_MS = SWEEP_INTERVAL_MS;
  let lastSweepPerf = -Infinity;

  /** Cleans up at most once per SWEEP_INTERVAL_MS, and only when an action has just obtained a validated time (no timer asks for one). */
  async function runSweepThrottled() {
    if (performance.now() - lastSweepPerf < SWEEP_MIN_GAP_MS) return;

    lastSweepPerf = performance.now();
    await runSweep();
  }

  async function runSweep() {
    try {
      if ((await requireNow()) === null) return;

      for (const url of await pipeline.releaseExpiredRelays()) client?.unblockRelay(url);

      const removed = await sweepExpired(nowSecs());

      for (const id of removed.listings) forgetListing(id);
      for (const id of removed.missions) removeMissionFromStore(id);
    } catch (err) {
      console.warn('[Orchestrator] Cleanup of expired records failed:', err);
    }
  }

  /** A cached listing the current search asks for goes into the list (and, for a map search, onto the map); the caller's own are always on the map. */
  function adoptListing(record: ListingRecord) {
    const inView = !!listingSession && matchesSession(record, listingSession);

    if (inView) {
      listingSession!.viewIds.add(record.id);
    }

    if (record.author === ownPubkey() || (inView && listingSession!.mode === 'map')) {
      upsertListingInStore(record);
    }

    if (inView) {
      scheduleListingViewPublish();
    }
  }

  function upsertListingInStore(
    record: ListingRecord,
  ) {
    appStore.update((s) => ({
      ...s,
      listings: {
        ...s.listings,
        [record.id]: record,
      },
    }));
  }

  function removeListingFromStore(
    id: string,
  ) {
    appStore.update((s) => {
      if (!(id in s.listings)) {
        return s;
      }

      const listings = {
        ...s.listings,
      };

      delete listings[id];

      return {
        ...s,
        listings,
      };
    });
  }

  function startTombstoneWatchers() {
    if (!client) return;

    // Only what is deleted from now on (minus the clock-skew overlap): the
    // catch-up for everything older is the per-relay mission sync
    // (syncMissionTombstonesFromRelay), which walks page by page. `since`
    // stays fixed: on a relay reconnect the stored subscription is replayed
    // with it and delivers what was missed since.
    missionTombstoneSub = client.subscribe(
      'tombstones-mission',
      buildFilter({
        kinds: [MISSION_KIND],
        tags: { t: [DELETION_TAG_VALUE] },
        since: nowSecs() - MISSION_SYNC_OVERLAP_SECS,
      }),
      (raw, relay) => {
        void ingestRaw([{ raw, relay, source: 'subscription' }]);
      },
    );
  }

  // ═══════════════════════════════════════════════════════════════════
  // Mission mode
  // ═══════════════════════════════════════════════════════════════════

  async function publishMission(payload: {
    dTag?: string;
    title: string;
    description: string;
    location: MissionLocation;
    lanes: MissionLanes;
  }) {
    if (!client) {
      setError('Not connected yet — try again in a moment.');
      return;
    }

    if (activeWorkflowToken) {
      rejectWhileBusy('missionSubmit');
      return;
    }

    const token = beginWorkflow();

    const dTag =
      payload.dTag ??
      `mission-${crypto.randomUUID()}`;

    const createdAt = await stampFor(`${client.pubkey}:${dTag}`);

    if (activeWorkflowToken !== token) return;

    if (createdAt === null) {
      setError(TIME_UNAVAILABLE);
      return;
    }

    // Editing a mission replaces it; only a new one counts against the limit.
    if (!payload.dTag && !(await checkPublishLimit('mission'))) return;

    if (activeWorkflowToken !== token) return;

    const tags: string[][] = [
      ['t', 'mission'],
      ['expiration', String(missionExpiration(createdAt))],
    ];

    if (
      payload.location.kind === 'point'
    ) {
      tags.push([
        'g',
        encode(
          payload.location.latitude,
          payload.location.longitude,
          LIVE_G6_PRECISION,
        ),
      ]);
    }

    const content = JSON.stringify({
      title: payload.title,
      description: payload.description,
      lanes: payload.lanes,
      location: payload.location,
    });

    const result =
      await client.publishReplaceableWithVerify({
        dTag,
        kind: MISSION_KIND,
        tags,
        content,
        createdAt,
        verifyFilter: {
          kinds: [MISSION_KIND],
          authors: [client.pubkey],
          '#d': [dTag],
        },
        query: {
          timeoutMs: MISSION_QUERY_TIMEOUT_MS,
          retries: 1,
        },
      });

    if (activeWorkflowToken !== token) return;

    if (result.status === 'failed') {
      setError(
        'Failed to publish mission — no relay confirmed it.',
      );
      return;
    }

    const own = await client.query(
      {
        kinds: [MISSION_KIND],
        authors: [client.pubkey],
        '#d': [dTag],
      },
      {
        timeoutMs: MISSION_QUERY_TIMEOUT_MS,
        retries: 1,
      },
    );

    if (activeWorkflowToken !== token) return;

    await ingestRaw(fromQuery(own, 'echo'));

    endWorkflow();

    // Fly to the mission and open its details.
    const published = get(appStore).missions[`${client.pubkey}:${dTag}`];

    if (published) {
      requestOpen(published, { fly: true, temporary: false });
    }
  }

  function upsertMissionInStore(
    record: MissionRecord,
  ) {
    appStore.update((s) => ({
      ...s,
      missions: {
        ...s.missions,
        [record.id]: record,
      },
    }));
  }

  function removeMissionFromStore(
    id: string,
  ) {
    appStore.update((s) => {
      if (!(id in s.missions)) {
        return s;
      }

      const missions = {
        ...s.missions,
      };

      delete missions[id];

      return {
        ...s,
        missions,
      };
    });
  }

  /**
   * Walks one relay's missions since `since`, newest first, page by page:
   * each page asks for the events up to `until` (the oldest `created_at` of
   * the previous page), and the walk ends when a page brings no event that
   * this relay hasn't delivered already and is shorter than the page limit.
   * A full page of events already seen means one second holds more events
   * than a page: that second is fetched whole before the walk moves on (see
   * pagedQuery.ts). This assumes the relay answers at least the page limit
   * per request; a relay capped below it can still cut a burst within one
   * second short.
   *
   * Returns true only if the relay answered every page completely (EOSE).
   * Anything else — not connected, stalled, dropped — is false: the events
   * received so far are processed and kept, but the run does not count.
   */
  async function syncMissionsFromRelay(url: string, since: number): Promise<boolean> {
    if (!client) return false;

    const run = await runRelayPages(
      relayPage(url, MISSION_QUERY_TIMEOUT_MS),
      buildFilter({ kinds: [MISSION_KIND], tags: { t: ['mission'] } }),
      {
        since,
        limit: MISSION_SYNC_PAGE_LIMIT,
        maxPages: Infinity,
        shouldStop: () => destroyed,
      },
    );

    return run.complete;
  }

  /**
   * The same walk for the mission tombstones: what was deleted while we were
   * away. A deleted mission is gone from the relay's mission list (its
   * tombstone replaced it), but a copy in our cache stays visible until the
   * tombstone reaches us — so the tombstones need the same page-by-page
   * walk as the missions, not a single request a relay may cut short.
   *
   * Returns true only if the relay answered every page completely.
   */
  async function syncMissionTombstonesFromRelay(url: string, since: number): Promise<boolean> {
    if (!client) return false;

    const run = await runRelayPages(
      relayPage(url, MISSION_QUERY_TIMEOUT_MS),
      buildFilter({ kinds: [MISSION_KIND], tags: { t: [DELETION_TAG_VALUE] } }),
      {
        since,
        limit: MISSION_SYNC_PAGE_LIMIT,
        maxPages: Infinity,
        shouldStop: () => destroyed,
      },
    );

    return run.complete;
  }

  /**
   * One sync run against one relay: first contact → everything of the last
   * MISSION_TTL_DAYS; later → only what is new since this relay's stored
   * cursor (minus a safety overlap). Missions and their tombstones are
   * walked one after the other. The cursor only advances after both
   * walks are complete, so a relay that stalls just keeps its old cursor and
   * is retried — every other relay is unaffected.
   */
  async function runMissionSyncForRelay(url: string) {
    if (!client || destroyed || missionSyncRunning.has(url)) return;

    const pendingRetry = missionSyncRetryTimers.get(url);

    if (pendingRetry) {
      clearTimeout(pendingRetry);
      missionSyncRetryTimers.delete(url);
    }

    missionSyncRunning.add(url);

    const validNow = await requireNow();

    if (validNow === null) {
      // No validated time: no sync now; the next relay connect or the next action tries again.
      missionSyncRunning.delete(url);
      return;
    }

    const startedAt = validNow;
    const windowStart = startedAt - MISSION_TTL_DAYS * 86400;
    const cursor = await getSyncCursor(url);

    const since =
      cursor === undefined
        ? windowStart
        : Math.max(windowStart, cursor - MISSION_SYNC_OVERLAP_SECS);

    let complete = false;

    try {
      complete =
        (await syncMissionsFromRelay(url, since)) &&
        (await syncMissionTombstonesFromRelay(url, since));
    } catch (err) {
      console.warn(`[Orchestrator] Mission sync with ${url} failed:`, err);
    }

    missionSyncRunning.delete(url);

    if (destroyed) return;

    if (complete) {
      await saveSyncCursor(url, startedAt);
      missionSyncFailures.delete(url);
      return;
    }

    // Incomplete: the cursor stays where it was. A relay that dropped is
    // picked up again by onRelayConnect when it reconnects; one that is
    // still connected but stalled is retried with a growing delay.
    if (!client.getConnectedRelayUrls().includes(url)) return;

    const failures = missionSyncFailures.get(url) ?? 0;

    missionSyncFailures.set(url, failures + 1);

    missionSyncRetryTimers.set(
      url,
      setTimeout(
        () => runMissionSyncForRelay(url),
        Math.min(MISSION_SYNC_RETRY_BASE_MS * 2 ** failures, MISSION_SYNC_RETRY_MAX_MS),
      ),
    );
  }

  /**
   * The live subscription goes up *before* any catch-up starts, so nothing
   * published while the syncs run can slip through; it reaches back
   * MISSION_SYNC_OVERLAP_SECS to absorb clock skew. After that every relay
   * syncs itself independently: the ones already connected right now, and
   * each one that connects later (first connect or reconnect) the moment it
   * does.
   */
  function startRelaySync() {
    if (!client) return;

    missionLiveSub = client.subscribe(
      'missions-live',
      buildFilter({
        kinds: [MISSION_KIND],
        tags: { t: ['mission'] },
        since: nowSecs() - MISSION_SYNC_OVERLAP_SECS,
      }),
      (raw, relay) => {
        void ingestRaw([{ raw, relay, source: 'subscription' }]);
      },
    );

    client.onRelayConnect(handleRelayConnect);

    for (const url of client.getConnectedRelayUrls()) {
      handleRelayConnect(url);
    }
  }

  /** What every relay gets as soon as it is connected (first connect and reconnect): the mission catch-up, and the question which of the caller's own listings were deleted meanwhile. */
  function handleRelayConnect(url: string) {
    runMissionSyncForRelay(url);
    checkOwnTombstonesOnRelay(url);
  }

  // ═══════════════════════════════════════════════════════════════════
  // Lifecycle (§11)
  // ═══════════════════════════════════════════════════════════════════

  onMount(async () => {
    const { sk } = await getKeypair();

    client = new NostrClient(sk, {
      onLog: (level, message) =>
        (level === 'warn'
          ? console.warn
          : console.log)(
          `[nostr] ${message}`,
        ),
    });

    appStore.update((s) => ({
      ...s,
      ownPubkey: client!.pubkey,
    }));

    client.onRelayCountChange(
      (connected) => {
        connectedRelays = connected;
      },
    );

    client.onRelayFault((url, reason) => {
      void pipeline.reportRelayFault(url, reason);
    });

    // Relays blocked earlier stay blocked, also across a restart, until their 24 hours are over.
    try {
      await pipeline.init();
      for (const url of pipeline.blockedRelays()) client.blockRelay(url);
    } catch (err) {
      console.warn('[Orchestrator] Blocked relays could not be loaded:', err);
    }

    client.connect();

    // The time-dependent part of the startup runs in the background, after the interface is up.
    void startTimeDependent();
  });

  /**
   * Everything at startup that depends on the time: cleanup, loading the
   * stored records, the deep link, the mission and tombstone sync. It asks
   * for a validated time; without one it does nothing and the next submit,
   * search or delete tries again.
   */
  let timeDependentStarted = false;
  let timeDependentStarting: Promise<void> | null = null;

  function startTimeDependent(): Promise<void> {
    if (timeDependentStarted) return Promise.resolve();

    timeDependentStarting ??= (async () => {
      try {
        if (!client || destroyed) return;

        if ((await requireNow()) === null) return;

        timeDependentStarted = true;

        // Expired records are removed from the database before anything is read from it.
        await runSweep();
        if (!workTime) return;

        const cached =
          await loadAllListings();

        const now = nowSecs();

        for (const record of cached) {
          // `createdAt`, `expiresAt` and an explicit participation mode are
          // required: a cached listing without them (or already expired) is
          // dropped from the cache.
          if (
            typeof record.createdAt !== 'number' ||
            record.expiresAt <= now ||
            !isInteractionMode(record.content?.interactionMode)
          ) {
            deleteListingPersisted(
              record.id,
            ).catch(() => {});
            continue;
          }

          cachedListings.set(record.id, record);
        }

        coverage = await loadCoverage(horizonSecs());

        // Only the caller's own listings are on the map after a start; anyone
        // else's appear through a search.
        const own: Record<string, ListingRecord> = {};

        for (const record of cachedListings.values()) {
          if (record.author === client.pubkey) own[record.id] = record;
        }

        if (Object.keys(own).length > 0) {
          appStore.update((s) => ({
            ...s,
            listings: { ...s.listings, ...own },
          }));
        }

        const cachedMissions =
          await loadAllMissions();

        if (cachedMissions.length > 0) {
          const hydratedMissions:
            Record<string, MissionRecord> = {};

          for (const mission of cachedMissions) {
            // `createdAt` and `expiresAt` are required: a cached mission
            // without them (or already expired) is dropped from cache and store.
            if (
              typeof mission.createdAt !== 'number' ||
              typeof mission.expiresAt !== 'number' ||
              mission.expiresAt <= now
            ) {
              deleteMissionPersisted(
                mission.id,
              ).catch(() => {});
              continue;
            }

            hydratedMissions[mission.id] =
              mission;
          }

          appStore.update((s) => ({
            ...s,
            missions: {
              ...s.missions,
              ...hydratedMissions,
            },
          }));
        }

        // Resolve an App.svelte deep link only after the Nostr client exists and
        // the local records are loaded: what the link fetches is then judged
        // against what we already hold.
        if (openDeepLink) {
          fetchEntityByDeepLink(openDeepLink);
        }

        startRelaySync();

        startTombstoneWatchers();


      } catch (err) {
        timeDependentStarted = false;
        console.warn('[Orchestrator] Startup could not finish:', err);
      } finally {
        timeDependentStarting = null;
      }
    })();

    return timeDependentStarting;
  }

  onDestroy(() => {
    cancelActiveLiveSession();

    missionTombstoneSub?.close();

    missionLiveSub?.close();

    destroyed = true;

    for (const timer of missionSyncRetryTimers.values()) {
      clearTimeout(timer);
    }

    missionSyncRetryTimers.clear();


    client?.disconnect();
  });

  // ═══════════════════════════════════════════════════════════════════
  // Workflow-status UI
  // ═══════════════════════════════════════════════════════════════════

  $: statusVisible =
    connectedRelays === 0 ||
    $appStore.inFlight ||
    !!$appStore.lastError;
</script>

{#if statusVisible}
  <div class="orchestrator-status">
    {#if connectedRelays === 0}
      <span class="row warn">
        Connecting…
      </span>
    {:else}
      <span class="row">
        {connectedRelays}
        relay{connectedRelays === 1 ? '' : 's'}
        connected
      </span>
    {/if}

    {#if $appStore.inFlight}
      <span class="row busy">
        Synchronizing…
      </span>

      <button
        class="abort"
        on:click={abortActiveWorkflow}
      >
        Abort
      </button>
    {/if}

    {#if $appStore.lastError}
      <span class="row error">
        {$appStore.lastError}
      </span>
    {/if}

  </div>
{/if}

<!--
  The search result list: presentational only, driven by the Orchestrator's
  own projection ($appStore.listingView) — same "dumb component, Store
  flows down, events flow up" contract as LiveOverlay below.
-->
{#if $appStore.listingView}
  <ListingResultList
    view={$appStore.listingView}
    on:open={(e) => openFromList(e.detail.id)}
    on:gap={(e) => loadListingGap(e.detail.lo, e.detail.hi)}
    on:widen={() => switchListingScope('wider')}
    on:narrow={() => switchListingScope('nearby')}
    on:close={closeListingList}
  />
{/if}

<!--
  Independent of the pill above (visible purely by $appStore.live's own
  presence, not tied to inFlight/statusVisible — a matched/expired LIVE
  session has already ended its workflow, inFlight is back to false, but
  the session itself stays on screen until the person dismisses it).
-->
{#if $appStore.live}
  <LiveOverlay
    record={$appStore.live}
    on:accept={acceptLiveOffer}
    on:reject={rejectLiveOffer}
    on:cancel={abortActiveWorkflow}
    on:done={clearLiveSession}
  />
{/if}

<style>
  .orchestrator-status {
    position: fixed;
    left: 50%;
    bottom: 1.5em;
    transform: translateX(-50%);
    z-index: 30;
    display: flex;
    align-items: center;
    gap: 0.75em;
    padding: 0.5em 1em;
    background: var(--glass-bg);
    backdrop-filter: var(--glass-blur);
    -webkit-backdrop-filter: var(--glass-blur);
    border: var(--glass-border);
    border-radius: 999px;
    color: #fff;
    font: 0.8em -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4);
  }

  .row {
    white-space: nowrap;
  }

  .row.warn {
    color: #ffcc66;
  }

  .row.busy {
    color: #2ae9c9;
  }

  .row.error {
    color: #ff6b6b;
  }

  .abort {
    background: transparent;
    border: 1px solid #ff6b6b;
    color: #ff6b6b;
    font-weight: 600;
    padding: 0.3em 0.85em;
    border-radius: 999px;
    cursor: pointer;
    font-size: 1em;
  }

  .abort:hover,
  .abort:focus-visible {
    background: rgba(255, 107, 107, 0.12);
  }
</style>
