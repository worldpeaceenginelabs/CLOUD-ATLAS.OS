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
  import { encode } from './orchestrator/geohash';
  import {
    initLive,
    stepLive,
    toLiveRecord,
    claimBody,
    claimTags,
    claimExpiry,
    counterTagOf,
    searchCells,
    watchedPeer,
    categoriesOf,
    anypayOf,
    nextDeadline,
    LIVE_G6_PRECISION,
    LIVE_HEARTBEAT_RETRY_SECS,
    restoreLive,
    partnerOf,
    type LiveState,
    type LiveInput,
    type LiveAction,
    type ClaimPurpose,
    type OutboxEntry,
  } from './live/liveMatch';
  import {
    getModelPolicy,
    ABSOLUTE_MAX_VALIDITY_DAYS,
    DELETION_TAG_VALUE,
    LIMITS,
    LISTING_KIND,
    LIVE_KIND,
    ENCRYPTED_KIND,
    MISSION_KIND,
    MISSION_TTL_DAYS,
    liveMessageExpiration,
    LIVE_END_TTL_SECS,
    LIVE_TTL_SECS,
    LIVE_DM_TTL_SECS,
    LIVE_POSITION_TTL_SECS,
    POSITION_KIND,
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
  import {
    saveLiveSession as saveStoredLiveSession,
    clearLiveSession as clearStoredLiveSession,
    loadLiveSession as loadStoredLiveSession,
    loadLiveOrders,
    saveLiveOrders,
    type StoredLiveOrder,
  } from './live/liveSessionStore';
  import { acquireLiveLock, releaseLiveLock } from './live/liveLock';
  import { createLiveWakeLock } from './live/wakeLock';
  import LiveOverlay from './live/LiveOverlay.svelte';
  import ListingResultList from './listing/ListingResultList.svelte';

  // ─── Tuning constants (orchestrator's own policy, not infrastructure) ──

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
   * A LIVE ride that is running (searching, confirming or matched) has
   * precedence over every other workflow: nothing else is started until it
   * is over. Looking at the map stays possible.
   */
  function liveBusy(): boolean {
    return !!liveState && (liveState.status === 'searching' || liveState.status === 'confirming' || liveState.status === 'matched');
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
    releaseSubmitLock();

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
    position?: (result: Extract<IngestResult, { status: 'position' }>) => void;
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

      case 'position':
        hooks.position?.(result);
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

  /** HexMenu locked itself with the tap (App.svelte); this lets go once the submit is dealt with. */
  function releaseSubmitLock() {
    appStore.update((s) => (s.submitting ? { ...s, submitting: false } : s));
  }

  async function handleSubmit(payload: HexMenuPayload, action: 'offer' | 'search') {
    try {
      await runSubmit(payload, action);
    } finally {
      releaseSubmitLock();
    }
  }

  async function runSubmit(payload: HexMenuPayload, action: 'offer' | 'search') {
    if (!client) {
      setError('Not connected yet — try again in a moment.');
      return;
    }

    if (activeWorkflowToken) {
      rejectWhileBusy('submit');
      return;
    }

    // A ride, running or still on screen, is closed first.
    if (liveState) {
      console.warn('[Orchestrator] Ignoring submit — a live ride is open.');
      return;
    }

    // What is still to be told to an earlier ride's partner goes first.
    void flushLiveOrders();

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
      // A LIVE ride is not a workflow: it has its own lane and its own buttons.
      if (await startLiveSession(role, effectiveModel, { ...content, anypay })) endWorkflow();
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

  // ═══════════════════════════════════════════════════════════════════
  // LIVE mode (§2): the decisions live in live/liveMatch.ts.
  // Here only: feed inputs in, carry actions out.
  // ═══════════════════════════════════════════════════════════════════

  /**
   * The one timer and the subscriptions of the running LIVE session. The timer
   * only wakes the machine up for its nearest deadline; the deadlines
   * themselves live in the machine's state.
   */
  interface LiveRuntime {
    timer?: ReturnType<typeof setTimeout>;
    /** The three subscriptions a session can have; which are open follows from its state (syncLiveSubs). */
    discovery?: { key: string; sub: SubscriptionHandle };
    peer?: { key: string; sub: SubscriptionHandle };
    inbox?: { key: string; sub: SubscriptionHandle };
  }

  /** The validated time for the overlay's "40 s ago": refreshed every few seconds, never read from the device clock. */
  let liveNow = 0;
  const liveClock = setInterval(() => {
    try {
      liveNow = nowSecs();
      // The map reads the same time for the age of the partner's marker.
      if (liveState) appStore.update((s) => (s.liveNow === liveNow ? s : { ...s, liveNow }));
    } catch {
      // No validated time yet.
    }
  }, 5000);

  let liveState: LiveState | null = null;
  let liveRuntime: LiveRuntime = {};

  function dTagOf(event: NostrEvent): string | undefined {
    return event.tags.find((t) => t[0] === 'd')?.[1];
  }

  async function startLiveSession(
    role: 'requester' | 'provider',
    model: string,
    content: Record<string, any>,
  ): Promise<boolean> {
    if (!client) return false;

    if (!(await acquireLiveLock(false, onLiveLockLost))) {
      setError('A live ride is open in another window.');
      return false;
    }

    const started = initLive({
      role,
      model,
      content,
      ownPubkey: client.pubkey,
      dTag: `live-${role}-${crypto.randomUUID()}`,
      matchCode: String(crypto.getRandomValues(new Uint32Array(1))[0] % 10000).padStart(4, '0'),
    });

    if ('error' in started) {
      releaseLiveLock();
      setError(started.error);
      return false;
    }

    clearTimeout(liveRuntime.timer);
    liveState = started.state;
    liveRuntime = {};
    void saveStoredLiveSession(liveState);
    syncBackgroundWithLive();
    runLiveActions(started.state.dTag, started.actions);
    return true;
  }

  /** Another window took the session over: this one lets go at once and ends nothing. */
  function onLiveLockLost() {
    stopLiveRuntime();
    liveState = null;
    syncBackgroundWithLive();
    appStore.update((s) => ({ ...s, live: null, liveElsewhere: true }));
  }

  /** Stops the timer and the subscriptions of the session on this window; the session itself, stored, stays as it is. */
  function stopLiveRuntime() {
    clearTimeout(liveRuntime.timer);
    liveRuntime.discovery?.sub.close();
    liveRuntime.peer?.sub.close();
    liveRuntime.inbox?.sub.close();
    liveRuntime = {};
  }

  /** Takes up a stored session: its deadlines are absolute, so it simply goes on. */
  async function resumeStoredLive(stored: LiveState) {
    let now = await requireNow();
    // Without a validated time nothing can be judged: asked again shortly, the session waits.
    while (now === null && !destroyed) {
      await new Promise((r) => setTimeout(r, LIVE_HEARTBEAT_RETRY_SECS * 1000));
      now = await requireNow();
    }
    if (now === null || destroyed || liveState) return;

    const step = restoreLive(stored, now);
    liveState = step.state;
    liveRuntime = {};
    appStore.update((s) => ({ ...s, liveElsewhere: false }));
    void saveStoredLiveSession(liveState);
    syncBackgroundWithLive();
    runLiveActions(liveState.dTag, step.actions);
    syncLiveSubs();
    armLiveTimer();
  }

  /** At the start: is there a session that was running? It comes first, before anything else is loaded. */
  async function restoreLiveSession() {
    if (!client) return;

    const stored = await loadStoredLiveSession();
    if (!stored || destroyed) return;

    if (stored.ownPubkey !== client.pubkey) {
      void clearStoredLiveSession();
      return;
    }

    if (!(await acquireLiveLock(false, onLiveLockLost))) {
      appStore.update((s) => ({ ...s, liveElsewhere: true }));
      return;
    }

    await resumeStoredLive(stored);
  }

  /** "Take over here": the session of the other window comes to this one. */
  async function takeOverLive() {
    if (!client) return;
    if (!(await acquireLiveLock(true, onLiveLockLost))) return;

    const stored = await loadStoredLiveSession();
    if (!stored || stored.ownPubkey !== client.pubkey) {
      releaseLiveLock();
      appStore.update((s) => ({ ...s, liveElsewhere: false }));
      return;
    }
    await resumeStoredLive(stored);
  }

  /** Feeds one input to the machine. Inputs of a session that is gone or replaced are dropped. */
  function feedLive(dTag: string, input: LiveInput, now?: number) {
    if (!liveState || liveState.dTag !== dTag) return;
    const step = stepLive(liveState, input, now ?? nowSecs());
    liveState = step.state;
    // Stored before anything is done: whatever the actions start, a reload finds the state they started from.
    // A session that is over is not stored: it is destroyed (action 'destroy').
    if (liveBusy()) void saveStoredLiveSession(liveState);
    runLiveActions(dTag, step.actions);
    syncLiveSubs();
    armLiveTimer();
    syncBackgroundWithLive();
  }

  /** Wakes the machine at its nearest deadline: one timer, replaced after every step, never stacked. */
  function armLiveTimer() {
    clearTimeout(liveRuntime.timer);
    liveRuntime.timer = undefined;
    if (!liveState) return;

    const next = nextDeadline(liveState);
    if (next === null) return;

    const dTag = liveState.dTag;
    // Never sooner than 250 ms: a timer that fires a hair early must not spin.
    const delayMs = Math.max(250, (next - nowSecs()) * 1000);
    liveRuntime.timer = setTimeout(() => void liveTick(dTag), delayMs);
  }

  /** The timer fired: the time is asked for afresh (never taken from a stopwatch that may have stood still) and the machine looks at its deadlines. */
  async function liveTick(dTag: string) {
    const now = await requireNow();
    if (!liveState || liveState.dTag !== dTag) return;

    if (now === null) {
      feedLive(dTag, { type: 'clockLost' });
      // The deadline is overdue but cannot be judged: ask again in a moment instead of spinning.
      clearTimeout(liveRuntime.timer);
      liveRuntime.timer = setTimeout(() => void liveTick(dTag), LIVE_HEARTBEAT_RETRY_SECS * 1000);
    } else feedLive(dTag, { type: 'tick' }, now);
  }

  function runLiveActions(dTag: string, actions: LiveAction[]) {
    for (const action of actions) runLiveAction(dTag, action);
  }

  function syncLiveStore() {
    if (!liveState) return;
    const dTag = liveState.dTag;
    const record = {
      ...toLiveRecord(liveState),
      partnerNotInformed: liveOrders.some((o) => o.kind === 'cancel' && o.session === dTag),
    };
    appStore.update((s) => ({ ...s, live: record }));
  }

  function runLiveAction(dTag: string, action: LiveAction) {
    switch (action.type) {
      case 'syncStore':
        syncLiveStore();
        return;

      case 'publishClaim':
        // A new handshake with a driver replaces what was still to be told to him about an earlier one.
        if (action.purpose === 'match' && liveState?.role === 'requester') dropFailedOrders(liveState.attempt?.driver, dTag);
        void publishLiveClaim(dTag, action.purpose, action.attempt);
        return;

      case 'publishFinal':
        void publishLiveFinal(action, liveLastCreatedAt.get(dTag) ?? 0);
        return;

      case 'sendFinal':
        void sendLiveFinal(action);
        return;

      case 'order':
        addLiveOrder(dTag, action.order);
        return;

      case 'sendEnd':
        void sendLiveEnd(action, livePositionCreatedAt.get(dTag) ?? 0);
        return;

      case 'fetchOffer':
        void fetchLiveOffer(dTag, action.pubkey, action.offerId);
        return;

      case 'sendPosition':
        void publishLivePosition(dTag);
        return;

      case 'send':
        void sendLiveMessage(dTag, action.entry);
        return;

      case 'destroy':
        destroyLiveSession(dTag);
        return;

      case 'discard':
        stopLiveRuntime();
        liveState = null;
        appStore.update((s) => ({ ...s, live: null }));
        return;
    }
  }

  /** Ids of the events the session's subscriptions brought in: forgotten with it. */
  const liveSeenIds = new Set<string>();

  /**
   * The session is over: everything it collected goes. What stays is the
   * machine's stripped state, shown as a frozen picture until "Close".
   */
  function destroyLiveSession(dTag: string) {
    stopLiveRuntime();
    // The last claim must not be followed by an older one handed to a relay that connects later.
    client?.forgetReplaceable(dTag, LIVE_KIND);
    liveLastCreatedAt.delete(dTag);
    livePositionCreatedAt.delete(dTag);
    pipeline.forget(liveSeenIds);
    liveSeenIds.clear();
    void clearStoredLiveSession();
    releaseLiveLock();
  }

  /** Opens, changes and closes the subscriptions so that they fit the state. */
  function syncLiveSubs() {
    if (!client || !liveState) return;
    const s = liveState;
    // Nothing is listened for before the own claim is out.
    const looking = (s.status === 'searching' || s.status === 'confirming') && s.expiresAt > 0;
    const partner = s.status === 'matched' ? partnerOf(s)?.pubkey : undefined;
    const peer = watchedPeer(s);
    // Claims and messages older than a minute are of no use any more.
    const recent = () => nowSecs() - LIVE_DM_TTL_SECS;

    const tags = looking ? { t: [counterTagOf(s)], g: searchCells(s), c: categoriesOf(s.content), y: anypayOf(s.content) } : null;
    liveRuntime.discovery = syncLiveSub(liveRuntime.discovery, `live-disc-${s.dTag}`, tags && JSON.stringify(tags), () =>
      buildFilter({ kinds: [LIVE_KIND], tags: tags!, since: recent() }),
    );

    liveRuntime.peer = syncLiveSub(liveRuntime.peer, `live-peer-${s.dTag}`, peer, () =>
      buildFilter({ kinds: [LIVE_KIND], authors: [peer!], since: recent() }),
    );

    // Before the match: messages to me. From the match: the partner's messages and positions, nothing else.
    const inbox = partner ? `partner:${partner}` : looking ? 'me' : null;
    liveRuntime.inbox = syncLiveSub(liveRuntime.inbox, `live-dm-${s.dTag}`, inbox, () =>
      partner
        ? buildFilter({ kinds: [DEFAULT_ENCRYPTED_KIND, POSITION_KIND], authors: [partner], tags: { p: [client!.pubkey] }, since: nowSecs() - LIVE_END_TTL_SECS })
        : buildFilter({ kinds: [DEFAULT_ENCRYPTED_KIND], tags: { p: [client!.pubkey] }, since: recent() }),
    );
  }

  function syncLiveSub(
    open: { key: string; sub: SubscriptionHandle } | undefined,
    id: string,
    key: string | null,
    filter: () => NostrFilter,
  ): { key: string; sub: SubscriptionHandle } | undefined {
    if (open?.key === key) return open;
    if (key === null || !client) {
      open?.sub.close();
      return undefined;
    }
    if (open) {
      open.sub.update(filter());
      return { key, sub: open.sub };
    }

    const dTag = liveState!.dTag;
    return { key, sub: client.subscribe(id, filter(), (raw, relay) => ingestLive(dTag, [{ raw, relay, source: 'subscription' }])) };
  }

  /** What the relays hand over for the running session goes through the pipeline and into the machine. */
  async function ingestLive(dTag: string, raw: Parameters<typeof ingestRaw>[0]) {
    const counter = liveState?.dTag === dTag ? counterTagOf(liveState) : null;
    if (!counter) return;
    const seen = (id: string) => liveSeenIds.add(id);

    await ingestRaw(raw, {
      live: ({ event, claim }) => {
        seen(event.id);
        // Only a claim of the kind a counterpart publishes.
        if (!event.tags.some((t) => t[0] === 't' && t[1] === counter)) return;
        feedLive(dTag, {
          type: 'counterpartClaim',
          pubkey: event.pubkey,
          requestId: dTagOf(event),
          content: event.content,
          createdAt: event.created_at,
          expiresAt: claim.expiresAt,
        });
      },
      message: ({ event, message }) => {
        seen(event.id);
        feedLive(dTag, {
          type: 'dm',
          sender: event.pubkey,
          eventId: event.id,
          createdAt: event.created_at,
          expiresAt: Number(event.tags.find((t) => t[0] === 'expiration')?.[1]),
          message,
        });
      },
      position: ({ event, matchId, position }) => {
        seen(event.id);
        if (position.end) feedLive(dTag, { type: 'partnerEnd', sender: event.pubkey, matchId, end: position.end });
        else feedLive(dTag, { type: 'position', sender: event.pubkey, matchId, createdAt: event.created_at, message: position });
      },
    });
  }

  /** Publishes the session's claim. Body and tags are built from the state as it is AFTER the time check. */
  async function publishLiveClaim(dTag: string, purpose: ClaimPurpose, attempt?: number) {
    // The driver's search area moves with him: his position is read afresh for a renewal.
    if (purpose === 'heartbeat' && liveState?.dTag === dTag && liveState.role === 'provider') {
      const pos = await devicePosition();
      if (pos && liveState?.dTag === dTag && liveState.status === 'searching') feedLive(dTag, { type: 'moved', ...pos });
    }

    const result = await (async (): Promise<{ ok: boolean; expiresAt: number } | null> => {
      if (!client) return { ok: false, expiresAt: 0 };

      const now = await publishTime();
      if (now === null) return { ok: false, expiresAt: 0 };
      // Nothing is sent from a session that is over.
      if (!liveState || liveState.dTag !== dTag || !liveBusy()) return null;

      const createdAt = Math.max(now, (liveLastCreatedAt.get(dTag) ?? 0) + 1);
      const expiresAt = claimExpiry(liveState, createdAt);
      if (expiresAt === null) return null;
      liveLastCreatedAt.set(dTag, createdAt);

      // Delivered = at least two distinct relays answered OK. Fewer: the claim is not reliably out there.
      const published = await client.publishReplaceableConfirmed({
        dTag,
        kind: LIVE_KIND,
        tags: claimTags(liveState, expiresAt),
        content: claimBody(liveState),
        createdAt,
      });

      return { ok: published.delivered, expiresAt };
    })();

    if (result) feedLive(dTag, { type: 'claimResult', purpose, ok: result.ok, expiresAt: result.expiresAt, attempt });
  }

  /**
   * The last claim of a session that is going away ("withdrawn"). The session
   * may already be gone when this runs, so nothing is read from it: body and
   * tags come with the action, and the newest `created_at` used so far was
   * taken before the session was removed.
   */
  async function publishLiveFinal(action: Extract<LiveAction, { type: 'publishFinal' }>, lastCreatedAt: number) {
    if (!client) return;

    const now = await publishTime();
    if (now === null) return;

    const createdAt = Math.max(now, lastCreatedAt + 1);
    await client.publishReplaceableConfirmed({
      dTag: action.dTag,
      kind: LIVE_KIND,
      tags: [...action.tags, ['expiration', String(createdAt + LIVE_TTL_SECS)]],
      content: action.body,
      createdAt,
    });
    client.forgetReplaceable(action.dTag, LIVE_KIND);
  }

  /** A message for a session that is going away: sent once, nobody waits for the result. */
  async function sendLiveFinal(action: Extract<LiveAction, { type: 'sendFinal' }>) {
    if (!client) return;

    const createdAt = await publishTime();
    if (createdAt === null) return;

    await client.sendEncryptedConfirmed(
      action.to,
      JSON.stringify({ type: 'abort', requestId: action.requestId, offerId: action.offerId, kind: action.kind }),
      createdAt,
      [['expiration', String(liveMessageExpiration('abort', createdAt))]],
    );
  }

  /** Asks the relays for one driver's offer. What comes back goes through the pipeline like everything else and reaches the machine as a claim. */
  async function fetchLiveOffer(dTag: string, pubkey: string, offerId: string) {
    if (!client || !liveState || liveState.dTag !== dTag) return;

    const answer = await client.query(
      { kinds: [LIVE_KIND], authors: [pubkey], '#d': [offerId], limit: 1 },
      { timeoutMs: 5000, retries: 0 },
    );

    await ingestLive(dTag, fromQuery(answer, 'query'));
  }

  /** Sends one entry of the machine's outbox and reports back. */
  async function sendLiveMessage(dTag: string, entry: OutboxEntry) {
    if ((await publishTime()) === null || !client) {
      // Without a checked time nothing is sent.
      feedLive(dTag, { type: 'sendResult', id: entry.id, ok: false });
      return;
    }

    const sent = await client.sendEncryptedConfirmed(
      entry.to,
      JSON.stringify({
        type: entry.type,
        requestId: entry.requestId,
        offerId: entry.offerId,
        ...(entry.kind ? { kind: entry.kind } : {}),
        ...(entry.code ? { code: entry.code } : {}),
      }),
      // The accept's created_at starts the handshake window: it is the machine's own time of it.
      entry.createdAt,
      [['expiration', String(liveMessageExpiration(entry.type, entry.createdAt))]],
    );

    feedLive(dTag, { type: 'sendResult', id: entry.id, ok: sent.delivered });
  }

  // ─── what has to arrive although its session is gone ────────────────

  /** Pause between two tries while an order is waiting. */
  const LIVE_ORDER_RETRY_MS = 10_000;
  let liveOrders: StoredLiveOrder[] = [];
  let liveOrdersTimer: ReturnType<typeof setTimeout> | undefined;
  let liveOrdersRunning = false;
  /** Something was added while a run was under way: it goes right after. */
  let liveOrdersAgain = false;

  function addLiveOrder(dTag: string, order: Extract<LiveAction, { type: 'order' }>['order']) {
    if (!client) return;
    const entry: StoredLiveOrder = {
      ...order,
      id: `${order.kind}:${order.requestId}:${order.to}`,
      from: client.pubkey,
      session: dTag,
      // Newer than the position it replaces, or the relays would keep the position.
      notBefore: (livePositionCreatedAt.get(dTag) ?? 0) + 1,
    };
    liveOrders = [...liveOrders.filter((o) => o.id !== entry.id), entry];
    void saveLiveOrders(liveOrders);
    void flushLiveOrders();
  }

  function dropFailedOrders(to: string | undefined, requestId: string) {
    const left = liveOrders.filter((o) => !(o.kind === 'failed' && o.to === to && o.requestId === requestId));
    if (left.length === liveOrders.length) return;
    liveOrders = left;
    void saveLiveOrders(liveOrders);
  }

  /** The end of a match as a position event: it replaces the sender's last position. */
  async function sendEndEvent(to: string, requestId: string, end: 'cancel' | 'done', createdAt: number): Promise<boolean> {
    if (!client) return false;
    const sent = await client.sendEncryptedConfirmed(
      to,
      JSON.stringify({ pos: null, end }),
      createdAt,
      [['d', `pos-${requestId}`], ['expiration', String(createdAt + LIVE_END_TTL_SECS)]],
      POSITION_KIND,
    );
    return sent.delivered;
  }

  /** "Done" is sent once. */
  async function sendLiveEnd(action: Extract<LiveAction, { type: 'sendEnd' }>, lastCreatedAt: number) {
    const now = await publishTime();
    if (now !== null) await sendEndEvent(action.to, action.requestId, action.end, Math.max(now, lastCreatedAt + 1));
  }

  /** Sends the waiting orders; each stays until two relays confirmed it. The event is built and signed now, with the validated time of now. */
  async function flushLiveOrders() {
    clearTimeout(liveOrdersTimer);
    if (!client || destroyed) return;
    if (liveOrdersRunning) {
      liveOrdersAgain = true;
      return;
    }
    liveOrdersRunning = true;
    liveOrdersAgain = false;

    try {
      for (const order of liveOrders.filter((o) => o.from === client!.pubkey)) {
        const now = await publishTime();
        if (now === null || !client) break;
        const createdAt = Math.max(now, order.notBefore);

        const delivered =
          order.kind === 'cancel'
            ? await sendEndEvent(order.to, order.requestId, 'cancel', createdAt)
            : (
                await client.sendEncryptedConfirmed(
                  order.to,
                  JSON.stringify({ type: 'failed', requestId: order.requestId, offerId: order.offerId, kind: order.abortKind }),
                  createdAt,
                  [['expiration', String(liveMessageExpiration('failed', createdAt))]],
                )
              ).delivered;

        if (delivered) {
          liveOrders = liveOrders.filter((o) => o !== order);
          void saveLiveOrders(liveOrders);
          syncLiveStore();
        }
      }
    } finally {
      liveOrdersRunning = false;
      if (!destroyed && liveOrders.some((o) => o.from === client?.pubkey)) {
        liveOrdersTimer = setTimeout(() => void flushLiveOrders(), liveOrdersAgain ? 0 : LIVE_ORDER_RETRY_MS);
      }
    }
  }

  /** `created_at` of the last position event per match: every one is newer than the one before, or the relays would keep the old one. */
  const livePositionCreatedAt = new Map<string, number>();

  /** The device position, once; null when there is none or it is not allowed. */
  function devicePosition(): Promise<{ lat: number; lon: number } | null> {
    return new Promise((resolve) => {
      const geo = typeof navigator !== 'undefined' ? navigator.geolocation : undefined;
      if (!geo) return resolve(null);

      const timer = setTimeout(() => resolve(null), 5000);
      geo.getCurrentPosition(
        (p) => {
          clearTimeout(timer);
          resolve({ lat: p.coords.latitude, lon: p.coords.longitude });
        },
        () => {
          clearTimeout(timer);
          resolve(null);
        },
        { maximumAge: 10_000, timeout: 4000, enableHighAccuracy: true },
      );
    });
  }

  /** Tells the other side of the match where we are (and the latest quick reply), encrypted. */
  async function publishLivePosition(dTag: string) {
    const pos = await devicePosition();
    const now = await requireNow();

    if (!client || !liveState || liveState.dTag !== dTag) return;
    const s = liveState;
    const partner = partnerOf(s);

    if (now === null || !partner || s.status !== 'matched' || !s.share) {
      feedLive(dTag, { type: 'positionResult', ok: false });
      return;
    }

    const createdAt = Math.max(now, (livePositionCreatedAt.get(dTag) ?? 0) + 1);
    livePositionCreatedAt.set(dTag, createdAt);

    const pill = s.share.pill;
    const body = JSON.stringify({
      pos,
      ...(pill ? { pill: { id: pill.id, seq: pill.seq } } : {}),
      ...(s.share.seenPillSeq > 0 ? { ack: s.share.seenPillSeq } : {}),
    });

    const sent = await client.sendEncryptedConfirmed(
      partner.pubkey,
      body,
      createdAt,
      [['d', `pos-${partner.requestId}`], ['expiration', String(createdAt + LIVE_POSITION_TTL_SECS)]],
      POSITION_KIND,
    );

    feedLive(dTag, { type: 'positionResult', ok: sent.delivered, pillSeq: pill?.seq, ...(pos ? { pos } : {}) });
  }

  function sendLivePill(id: string) {
    if (liveState) feedLive(liveState.dTag, { type: 'userPill', id });
  }

  function acceptLiveOffer() {
    if (liveState) feedLive(liveState.dTag, { type: 'userAccept' });
  }

  function rejectLiveOffer() {
    if (liveState) feedLive(liveState.dTag, { type: 'userReject' });
  }

  function cancelActiveLiveSession() {
    if (liveState) feedLive(liveState.dTag, { type: 'cancel' });
  }

  /** After a match: the ride is cancelled, or the match code was confirmed. It is over here at once. */
  function endLiveMatch(kind: 'abort' | 'done') {
    if (liveState) feedLive(liveState.dTag, { type: 'userEnd', kind });
  }

  let liveRestarting = false;

  /** "Search again" / "Offer again": a plain new session with the inputs of the last one; the driver's position is read afresh. */
  async function liveAgain() {
    const s = liveState;
    if (!s || liveRestarting || (s.status !== 'expired' && s.status !== 'ended')) return;
    liveRestarting = true;

    try {
      const { role, model } = s;
      let content = s.content;

      if (role === 'provider') {
        const pos = await devicePosition();
        if (!pos) {
          setError('Your position is not available.');
          return;
        }
        content = { ...content, location: { geometry: 'point', point: { latitude: pos.lat, longitude: pos.lon } } };
      }
      if ((await requireNow()) === null) {
        setError(TIME_UNAVAILABLE);
        return;
      }
      if (liveState !== s) return;

      // The menu stays locked across the change from the old session to the new one.
      appStore.update((st) => ({ ...st, submitting: true }));
      feedLive(s.dTag, { type: 'dismiss' });
      void flushLiveOrders();
      await startLiveSession(role, model, content);
    } finally {
      liveRestarting = false;
      releaseSubmitLock();
    }
  }

  function clearLiveSession() {
    if (liveState) feedLive(liveState.dTag, { type: 'dismiss' });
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
        shouldStop: () => destroyed || liveBusy(),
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
    missionTombstoneSub?.close();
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
        shouldStop: () => destroyed || liveBusy(),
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
        shouldStop: () => destroyed || liveBusy(),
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

    // A LIVE ride is running: the catch-up is started again, from the cursor, when it is over.
    if (liveBusy()) return;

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

    client.onRelayConnect(handleRelayConnect);

    missionLiveSub?.close();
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

    for (const url of client.getConnectedRelayUrls()) {
      handleRelayConnect(url);
    }
  }

  /** The startup finished: the mission subscriptions and the catch-up may run (unless a LIVE ride is running). */
  let missionWorkReady = false;

  /** Starts the standing mission work, or starts it again after a LIVE ride. Does nothing while a ride runs or when it is up already. */
  function startMissionBackground() {
    if (!client || destroyed || !missionWorkReady || liveBusy() || missionLiveSub) return;
    startRelaySync();
    startTombstoneWatchers();
  }

  /** A LIVE ride starts: the mission subscriptions and retry timers stop, so the ride has the phone's attention and the relays' bandwidth. */
  function pauseMissionBackground() {
    // A relay that (re)connects during the ride is not synced; the catch-up of every connected relay starts again when the ride is over.
    client?.onRelayConnect(null);
    missionLiveSub?.close();
    missionLiveSub = null;
    missionTombstoneSub?.close();
    missionTombstoneSub = null;
    for (const timer of missionSyncRetryTimers.values()) clearTimeout(timer);
    missionSyncRetryTimers.clear();
  }

  let liveWasBusy = false;
  /** The screen stays on while a ride runs (see live/wakeLock.ts). */
  const liveWakeLock = createLiveWakeLock();

  /** Called whenever the ride may have started or ended. */
  function syncBackgroundWithLive() {
    const busy = liveBusy();
    if (busy === liveWasBusy) return;
    liveWasBusy = busy;
    liveWakeLock.hold(busy);

    if (busy) pauseMissionBackground();
    else startMissionBackground();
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

    // A LIVE session that was running comes first.
    await restoreLiveSession();

    liveOrders = await loadLiveOrders();
    void flushLiveOrders();
    if (liveState) syncLiveStore();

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

        missionWorkReady = true;
        startMissionBackground();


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
    // A running LIVE session is not ended by the page going away: it is stored and picked up again.
    stopLiveRuntime();
    clearTimeout(liveOrdersTimer);
    releaseLiveLock();
    clearInterval(liveClock);

    missionTombstoneSub?.close();

    missionLiveSub?.close();

    destroyed = true;
    liveWakeLock.dispose();

    for (const timer of missionSyncRetryTimers.values()) {
      clearTimeout(timer);
    }

    missionSyncRetryTimers.clear();


    client?.disconnect();
  });

  // ═══════════════════════════════════════════════════════════════════
  // Workflow-status UI
  // ═══════════════════════════════════════════════════════════════════

  /** A LIVE ride searches, confirms or is matched: it has its own buttons, the workflow's Abort is not shown. */
  $: liveRunning =
    $appStore.live?.status === 'searching' ||
    $appStore.live?.status === 'confirming' ||
    $appStore.live?.status === 'matched';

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

      {#if !liveRunning}
        <button
          class="abort"
          on:click={abortActiveWorkflow}
        >
          Abort
        </button>
      {/if}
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
{#if $appStore.liveElsewhere && !$appStore.live}
  <div class="live-elsewhere">
    <p>A live ride is open in another window.</p>
    <button type="button" on:click={takeOverLive}>Take over here</button>
  </div>
{/if}

{#if $appStore.live}
  <LiveOverlay
    record={$appStore.live}
    now={liveNow}
    on:pill={(e) => sendLivePill(e.detail)}
    on:accept={acceptLiveOffer}
    on:reject={rejectLiveOffer}
    on:cancel={cancelActiveLiveSession}
    on:done={clearLiveSession}
    on:again={liveAgain}
    on:abort={() => endLiveMatch('abort')}
    on:finish={() => endLiveMatch('done')}
  />
{/if}

<style>
  .live-elsewhere {
    position: fixed;
    left: 50%;
    bottom: 5em;
    transform: translateX(-50%);
    z-index: 31;
    display: flex;
    align-items: center;
    gap: 1em;
    padding: 0.7em 1em;
    border-radius: 12px;
    background: rgba(20, 24, 32, 0.92);
    color: #fff;
  }

  .live-elsewhere p {
    margin: 0;
  }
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
