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
  // Mounted once, persistently, alongside HexMenu/Cesium — it owns the
  // relays (orchestrator/relays.ts), the mission sync, and whatever LIVE
  // heartbeat/expansion is currently in progress, none of which should be
  // torn down between individual user actions. New work arrives through the
  // Store: whoever wants something calls a request function of appStore.ts
  // (requestSubmit, requestDelete, …), the Orchestrator takes the waiting
  // requests and carries each out once — no prop, no event bus, no wrapper.
  // What it shows on screen it does not draw itself: the status pill, the
  // result list and the LIVE card are components of the OverlayLayer that read
  // what the Orchestrator writes into the Store.
  //
  // Exactly one workflow (a LIVE search/offer, a LISTING search/offer, a
  // listing gap load or area switch, or a Mission publish) may run at a time. A
  // 'submit' or 'mission' request while one is already active is ignored — the
  // only way to stop a running workflow is the "Abort" request, sent by the
  // status pill. `$appStore.inFlight` reflects exactly this "a workflow is
  // active" state. A mission publish drives its workflow through the same
  // beginWorkflow/endWorkflow/activeWorkflowToken mechanism as 'submit'.
  //
  // 'delete', 'importKey' and the deep link in `$appStore.deepLink` (asks what
  // is on the linked slot and opens it) are each their own small isolated operation rather than a bounded
  // workflow (none runs *through* beginWorkflow/endWorkflow). A delete is
  // however *refused* while a workflow is active (a delete racing an
  // in-flight publish of the same entity could leave the store showing
  // something already deleted); the deep link is a pure read and stays
  // ungated.
  // -----------------------------------------------------------------------

  import { onMount, onDestroy } from 'svelte';
  import { get } from 'svelte/store';
  import {
    NostrClient,
    buildFilter,
    type NostrFilter,
    type ReplaceableEventInput,
    type RelayLine,
  } from './nostr';
  import { encode } from './orchestrator/geohash';
  import { location as deviceLocation } from './cesium/api';
  import { reportRelays } from './shared/shell';
  import {
    LIVE_G6_PRECISION,
  } from './live/liveMatch';
  import {
    getModelPolicy,
    ABSOLUTE_MAX_VALIDITY_DAYS,
    BEACON_D_TAG,
    BEACON_GEOHASH_PRECISION,
    BEACON_KIND,
    BEACON_TTL_SECS,
    DELETION_TAG_VALUE,
    LABEL,
    LIMITS,
    LISTING_KIND,
    MISSION_KIND,
    MISSION_TTL_DAYS,
    listingExpiration,
    missionExpiration,
    offerSearchValues,
    slotIds,
    freeSlot,
    tombstoneExpiration,
    zonedFromLocalDateTime,
    deviceTimeZone,
    type ListingModelPolicy,
    type EntityClass,
  } from './orchestrator/SharedValidationRules';
  import { getNow, cachedNow } from './orchestrator/TimeSync';
  import { getKeypair, restoreKey } from './orchestrator/keyManager';
  import {
    appStore,
    takeRequests,
    openRecord,
    settlePendingLink,
    setConnectedRelays,
    setRelaysLost,
    setPublishing,
    setAsking,
    setBusyText,
    setListings,
    putRecord,
    noteRecord,
    dropRecord,
    showError,
    finishMissionSave,
    setRelayList,
    setRelayAdd,
    type AppState,
    type ListingRecord,
    type MissionRecord,
    type MissionSubmission,
    type HexMenuPayload,
    type OrchestratorRequest,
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
  import {
    areaKey,
    buildListingRows,
    categoryIdsOf,
    matchesSearch,
    searchFilter,
    segmentKey,
    type ListingSearch,
  } from './orchestrator/listingView';
  import { slotQueries, type SlotKey } from './orchestrator/tombstoneCheck';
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
  import { createRelays, type AskOptions, type RelaysApi } from './orchestrator/relays';
  import { recall, remember, confirmedRelays, noteConfirmedRelay } from './orchestrator/deviceStore';
  import { linkMatches } from './shared/windowLock';
  import { sweepExpired, SWEEP_INTERVAL_MS } from './orchestrator/dbSweep';
  import { isInteractionMode, type InteractionMode, type LocationValue } from './hexmenu/domains';
  import { createLiveRuntime, type IngestHooks } from './live/liveRuntime';
  import { LIVE_OFFLINE_NOTICE_SECS } from './live/liveTimings';
  import { diagAttach, diagBeacon, diagDiscarded, diagFollow, diagLine, diagLiveSeen } from './live/liveDiag'; // DIAG
  // ─── Tuning constants (orchestrator's own policy, not infrastructure) ──

  const LISTING_SEARCH_PRECISION_INITIAL = 5;
  const LISTING_QUERY_TIMEOUT_MS = 15_000;
  /** A listing search shows the newest N listings per relay; older ones come page by page through the gap buttons. */
  const LISTING_PAGE_LIMIT = 100;
  const MISSION_QUERY_TIMEOUT_MS = 20_000;

  /** Mission sync pages are requested newest-first and walk backwards through `until`. A relay may answer with fewer events than this (its own cap) — the sync keeps going until a page brings nothing new. */
  const MISSION_SYNC_PAGE_LIMIT = 100;
  /** How far into the past a mission sync reaches beyond the last complete one, to absorb the clock skew of other clients and late propagation. */
  const MISSION_SYNC_OVERLAP_SECS = 3600;
  /** Missions are asked for at app start and then this often. */
  const MISSION_SYNC_INTERVAL_MS = 60 * 60_000;
  /** The own entries are asked for once at app start; after a failure again after this, doubling up to the maximum. */
  const OWN_FETCH_RETRY_BASE_MS = 30_000;
  const OWN_FETCH_RETRY_MAX_MS = 300_000;

  // ═══════════════════════════════════════════════════════════════════
  // Entry point (§1) — the requests in the Store
  // ═══════════════════════════════════════════════════════════════════

  // Windows and the menu ask for something by calling one of appStore.ts's request functions (requestSubmit,
  // requestDelete, …); the Orchestrator takes what is waiting and carries it out once, oldest first.
  $: if ($appStore.requests.length) for (const request of takeRequests()) handleRequest(request);

  function handleRequest(request: OrchestratorRequest) {
    switch (request.type) {
      case 'submit':
        void handleSubmit(request.payload, request.action);
        break;
      case 'delete':
        void deleteOwn(request.id, request.kind);
        break;
      case 'mission':
        void publishMission(request.mission, request.nonce);
        break;
      case 'importKey':
        void importKey(request.input);
        break;
      case 'live':
        live.tap(request.button, request.pillId);
        break;
      case 'openFromList':
        openFromList(request.id);
        break;
      case 'listGap':
        void loadListingGap(request.lo, request.hi);
        break;
      case 'listScope':
        void switchListingScope(request.scope);
        break;
      case 'closeList':
        closeListingList();
        break;
      case 'endSearch':
        endListingSearch();
        break;
      case 'abort':
        abortActiveWorkflow();
        break;
      case 'addRelay':
        void addRelay(request.input);
        break;
    }
  }

  /** A relay entered by hand in the profile: tested, then taken in. */
  async function addRelay(input: string) {
    if (!relays || get(appStore).relayAdd?.result === 'testing') return;

    setRelayAdd({ input, result: 'testing' });
    setRelayAdd({ input, result: await relays.add(input) });
  }

  /**
   * A key pasted into the profile panel (see profile/ProfilePanel.svelte): a small isolated operation, not a
   * workflow. The outcome goes back through the Store only — the running client keeps its old key, so success
   * sets `reloadRequired`.
   */
  async function importKey(input: string) {
    appStore.update((s) => ({ ...s, keyImportError: null }));

    const outcome = await restoreKey(input);

    appStore.update((s) =>
      outcome === 'ok' ? { ...s, reloadRequired: true } : { ...s, keyImportError: outcome },
    );
  }

  // A deep link (domain, author, slot, uid) in `$appStore.deepLink` is opened by openLink(): the slot is asked
  // about like any other, so what arrives goes through the normal receive pipeline.
  // When the link is opened: see the statement below startTimeDependent.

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
  // `publishing` (in the Store): the running workflow publishes and cannot be aborted. What was published is in the person's list, to be deleted there.

  function beginWorkflow(publishes = false): symbol {
    const token = Symbol('workflow');
    activeWorkflowToken = token;
    setPublishing(publishes);
    appStore.update((s) => ({ ...s, inFlight: true, lastError: null }));
    return token;
  }

  /** The one and only place inFlight goes back to false — clears the workflow token first, so any already-in-flight await's guard check fails from this point on. */
  function endWorkflow(patch: Partial<AppState> = {}) {
    activeWorkflowToken = null;
    setPublishing(false);
    setBusyText(null);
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
    console.warn(`[Orchestrator] Ignoring ${what} — a workflow is already active.`);
    appStore.update((s) => ({
      ...s,
      lastError: 'Still syncing — try again when it has finished.',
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
    releaseSubmitLock();
    listingStop?.abort();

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
  /** The relay list (orchestrator/relays.ts); there as soon as the client is. */
  let relays: RelaysApi | null = null;
  // `relaysLost` (in the Store), for the ride's card: a running ride without a relay for a while, not just while the
  // connections are built anew. Without a ride no relay is connected.
  let lostTimer: ReturnType<typeof setTimeout> | undefined;
  $: if ($appStore.connectedRelays > 0 || !($appStore.live && live.isBusy())) stopLostTimer();
  else startLostTimer();

  function startLostTimer() {
    lostTimer ??= setTimeout(() => setRelaysLost(true), LIVE_OFFLINE_NOTICE_SECS * 1000);
  }

  function stopLostTimer() {
    clearTimeout(lostTimer);
    lostTimer = undefined;
    setRelaysLost(false);
  }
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

  interface ListingSearchSession extends ListingSearch {
    /** Ids of the cached listings that belong to the list right now. */
    viewIds: Set<string>;
    /** Stored listings that are held back until the relays were asked what is on their slots. */
    unchecked: Set<string>;
    /** Ids whose slot question a section has answered completely in this session. Asked again, on the next fetch, until then. */
    checked: Set<string>;
    /** When the newest page of an area was last answered completely by every relay asked (epoch ms). No entry means the area is not loaded yet in this search — switching to it tries again. */
    fetched: Record<string, { at: number }>;
  }

  let listingSession: ListingSearchSession | null = null;
  /** The workflow token of the listing workflow the open list started, so closing the list only aborts its own work. */
  let listingWorkflowToken: symbol | null = null;

  /** Ends what the running search is waiting for on the relays. */
  let listingStop: AbortController | null = null;

  // ─── Mission sync — asked for at app start and every hour ──
  //
  // No standing subscription: it asks what is on the slots of the missions we
  // hold, then for the missions published since the last complete sync, then
  // about the slots of those. It pauses during a LIVE ride and during a listing
  // search. A mission tombstone only has to outlive the longest-lived copy of
  // what it retires — see tombstoneExpiration() in SharedValidationRules.ts.
  // Listings are asked about by the search that shows them, and the caller's
  // own entries come with fetchOwnEntries.

  /** The startup finished: the missions may be asked for. */
  let missionWorkReady = false;
  let missionTimer: ReturnType<typeof setTimeout> | undefined;
  let missionStop: AbortController | null = null;
  /** When the next sync is due (performance.now). */
  let missionDueAt = 0;
  let ownFetchTimer: ReturnType<typeof setTimeout> | undefined;
  let sweepTimer: ReturnType<typeof setInterval> | undefined;
  let destroyed = false;

  // ─── The receive path: every incoming event goes through the pipeline ────
  //
  // Every place in this file that receives an event from a relay — listing
  // searches, mission syncs, live subscriptions, our own publish read-backs,
  // slot questions, LIVE claims and messages — hands it,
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
    isHeldBack: (event) => live.isPendingMarker(event.id),
    onBlacklisted: (info) => dropBlacklisted(info),
    onRelayBlocked: (url) => handleRelayBlocked(url),
  });

  /** A relay delivered something no honest relay delivers: stop using it (the pipeline keeps the block for 24 hours). */
  function handleRelayBlocked(url: string) {
    if (!client) return;

    client.blockRelay(url);
    relays?.blocksChanged();

    if (relays?.usable().length === 0) {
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

  /** Runs the events through the pipeline and applies every result, in order. */
  async function ingestRaw(items: IngestItem[], hooks: IngestHooks = {}, seen?: Set<string>): Promise<IngestResult[]> {
    const results = await pipeline.ingestMany(items, seen);

    results.forEach((result, i) => {
      // DIAG: what a ride receives is written by liveRuntime.ts.
      if ((result.status === 'rejected' || result.status === 'error') && !hooks.live && !hooks.position) diagDiscarded(items[i], result);
      applyResult(result, hooks);
    });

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
          tellIfOpenMissionGone(entity.id, entity.uid);
          putRecord(entity);
        }

        return;
      }

      case 'deleted':
        if (result.entity === 'listing') forgetListing(result.id);
        else {
          if (result.cause === 'tombstone') tellIfOpenMissionGone(result.id);
          dropRecord(result.id);
        }
        return;

      case 'live':
        diagLiveSeen(result.event.tags.find((t) => t[0] === 'g')![1]); // DIAG
        hooks.live?.(result);
        return;

      case 'beacon':
        // The own dot on the map comes from the own position.
        if (result.pubkey !== client?.pubkey) diagBeacon(result.pubkey, { geohash: result.geohash, createdAt: result.createdAt }); // DIAG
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
    diagLine(`Blocked ${info.pubkey}: ${info.reason}`); // DIAG
    for (const id of info.listings) forgetListing(id);
    for (const id of info.missions) dropRecord(id);
  }

  /** The mission whose details are open is gone (deleted, or its slot holds another one now): they close, and the person is told. */
  function tellIfOpenMissionGone(id: string, uid?: string) {
    const { selectedId, missions } = get(appStore);
    const open = selectedId === id ? missions[id] : undefined;

    if (open && open.uid !== uid) showError('This mission has been deleted.');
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
  function relayPage(line: RelayLine, timeoutMs: number, unanswered: () => void): RelayPageQuery {
    return async (filter) => {
      const answer = await line.request(filter, timeoutMs);
      if (!answer.complete) unanswered();
      const results = await ingestRaw(answer.events.map((raw) => ({ raw, relay: line.url, source: 'query' as const })));

      const events: PagedEvent[] = [];

      answer.events.forEach((raw, i) => {
        const paged = pagedEventOf(raw, results[i]);
        if (paged) events.push(paged);
      });

      // An answer of which something could not be saved counts as not received: it is asked for again.
      const saved = !results.some((r) => r.status === 'error' && r.unsaved);

      return { events, complete: answer.complete && saved };
    };
  }

  const TIME_UNAVAILABLE =
    'The time could not be checked online right now, so nothing can be done that depends on it. Check your connection and try again.';
  const NO_RELAY = "Couldn't reach any relay — try again.";

  const kindOf = (cls: EntityClass) => (cls === 'mission' ? MISSION_KIND : LISTING_KIND);

  /**
   * Asks a section what is on these slots now and runs the answers through the pipeline: a newer entry or a
   * tombstone takes effect as it arrives (`onAnswer` after each). `complete`: one section answered everything.
   */
  async function askSlots(
    kind: number,
    keys: readonly SlotKey[],
    since: number,
    options: AskOptions & { onAnswer?: () => void } = {},
  ): Promise<{ complete: boolean; reached: boolean }> {
    if (!relays) return { complete: false, reached: false };
    if (keys.length === 0) return { complete: true, reached: false };

    const queries = slotQueries(keys, kind, since);
    const timeoutMs = kind === MISSION_KIND ? MISSION_QUERY_TIMEOUT_MS : LISTING_QUERY_TIMEOUT_MS;

    return relays.ask(
      async (line) => {
        for (const filters of queries) {
          const answer = await line.request(filters, timeoutMs);
          const results = await ingestRaw(answer.events.map((raw) => ({ raw, relay: line.url, source: 'query' as const })));
          options.onAnswer?.();

          // An answer of which something could not be saved counts as not received.
          if (!answer.complete || results.some((r) => r.status === 'error' && r.unsaved)) {
            return { answered: false, value: null };
          }
        }

        return { answered: true, value: null };
      },
      { ...options, timeoutMs },
    );
  }

  /**
   * Tells the relays that the app is used here: the geohash of 4 characters and nothing else. It waits for the
   * position; without one nothing is sent, and nothing depends on it.
   */
  async function sendBeacon() {
    try {
      const { lat, lon } = await deviceLocation.position.waitForFix();
      const now = await getNow();
      if (now === null || !client || !relays || destroyed) return;

      await relays.publish(
        client.signReplaceable({
          kind: BEACON_KIND,
          dTag: BEACON_D_TAG,
          tags: [['g', encode(lat, lon, BEACON_GEOHASH_PRECISION)], ['expiration', String(now + BEACON_TTL_SECS)]],
          content: '',
          createdAt: now,
        }),
      );
    } catch (err) {
      console.warn('[Orchestrator] No beacon sent:', err);
    }
  }

  /** The beacons the relays of one section hold, page by page, through the pipeline. False if no relay answered. */
  async function scanBeacons(): Promise<boolean> {
    const now = await getNow();
    if (now === null || !relays) return false;

    const asked = await relays.ask(
      async (line) => {
        let answered = true;
        const run = await runRelayPages(
          relayPage(line, LISTING_QUERY_TIMEOUT_MS, () => (answered = false)),
          buildFilter({ kinds: [BEACON_KIND] }),
          { since: now - BEACON_TTL_SECS, limit: LISTING_PAGE_LIMIT, maxPages: Infinity, shouldStop: () => destroyed },
        );
        return { answered: answered && run.complete, value: null };
      },
      { timeoutMs: LISTING_QUERY_TIMEOUT_MS },
    );

    return asked.reached;
  }

  /** The validated time, but newer than everything held for the slot: an entry or a tombstone must be strictly newer than what it replaces. */
  async function stampFor(kind: number, dTag: string): Promise<number | null> {
    const now = await getNow();
    if (now === null) return null;

    const held = await pipeline.latestStamp(kind, ownPubkey(), dTag);
    return held === undefined ? now : Math.max(now, held + 1);
  }

  function tombstoneTags(kind: number, createdAt: number): string[][] {
    return [['t', DELETION_TAG_VALUE], ['expiration', String(tombstoneExpiration(kind, createdAt))]];
  }

  /**
   * Deletes one of the caller's own listings or missions (`id`: the
   * `${author}:${dTag}` shown in the store). The marker goes out through the
   * outbox (liveRuntime.ts): the entry stays, as "Deleting…", until every
   * section of relays has confirmed it. Without any relay nothing changes.
   * Not a workflow.
   */
  async function deleteOwn(id: string, entity: 'listing' | 'mission') {
    if (!client) return;

    const kind = kindOf(entity);
    const record = entity === 'mission' ? get(appStore).missions[id] : cachedListings.get(id);

    if (!record || record.author !== client.pubkey || live.isDeleting(kind, record.author, record.dTag)) return;

    const createdAt = await stampFor(kind, record.dTag);

    if (createdAt === null) {
      // Not setError(): that would end a workflow that is running.
      showError(TIME_UNAVAILABLE);
      return;
    }

    const marker = client.signReplaceable({
      dTag: record.dTag,
      kind,
      tags: tombstoneTags(kind, createdAt),
      content: '',
      createdAt,
    });

    diagLine(`Deleting ${entity} ${record.dTag}`); // DIAG
    if (!(await live.queueDelete(marker, confirmedRelays(id, record.uid)))) showError(NO_RELAY);
  }

  /**
   * Opens what a link means: asks what is on its slot and shows the entry as soon
   * as it is there. If it is not, the person is told — "no longer available" only
   * if a section answered completely.
   */
  async function openLink(link: DeepLink) {
    const kind = link.domain === 'mission' ? MISSION_KIND : LISTING_KIND;
    const id = `${link.author}:${link.dTag}`;

    const now = await getNow();

    if (now === null) {
      showError(TIME_UNAVAILABLE);
      return;
    }

    const held = () => {
      const record = kind === MISSION_KIND ? get(appStore).missions[id] : cachedListings.get(id);
      return record && record.expiresAt > now && linkMatches(link, record) ? record : undefined;
    };

    let opened = false;

    const open = () => {
      const record = opened ? undefined : held();
      if (!record) return;

      opened = true;

      // Someone else's listing is not on the map: it is shown the way a list row does.
      const drawn = !!(get(appStore).listings[id] ?? get(appStore).missions[id]);

      openRecord(record, {
        fly: !drawn && record.kind === 'listing' && record.content.interactionMode !== 'online' && !!record.location,
        temporary: !drawn,
      });
    };

    // What is known already opens at once; the answer of the relays may still take it back.
    open();

    const asked = await askSlots(kind, [{ author: link.author, dTag: link.dTag }], horizonSecs(now, kind), { onAnswer: open });

    open();

    if (!held()) {
      showError(
        asked.complete
          ? `This ${kind === MISSION_KIND ? 'mission' : 'listing'} is no longer available.`
          : NO_RELAY,
      );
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
    if (live.isOpen()) {
      console.warn('[Orchestrator] Ignoring submit — a live ride is open.');
      return;
    }

    const domain = tagValue(payload.tags, 'domain');
    const model = tagValue(payload.tags, 'model');

    if (!domain || !model) {
      setError('Payload is missing domain or model.');
      return;
    }

    diagLine(`${action === 'offer' ? 'Offer' : 'Search'}: ${domain}/${model}`); // DIAG

    let content: Record<string, any>;

    try {
      content = JSON.parse(payload.content);
    } catch {
      setError('Payload content is not valid JSON.');
      return;
    }

    const policy = getModelPolicy(model);

    if (!policy) {
      setError(`No operating-mode policy known for model "${model}".`);
      return;
    }

    // A LIVE ride is not a workflow: it has its own steps (live/liveRuntime.ts), buttons and messages (LiveView).
    if (policy.mode === 'LIVE') {
      const role = action === 'offer' ? 'provider' : 'requester';
      const started = live.start(role, model, content);
      // From here on the LiveView keeps the menu locked, and lets go as soon as the person leaves it.
      releaseSubmitLock();
      if (!(await started)) return;
      void startTimeDependent();
      return;
    }

    const token = beginWorkflow(policy.mode === 'LISTING' && action === 'offer');

    // Everything below depends on the time: without a validated one nothing is searched or published.
    const now = await getNow();

    if (now === null) {
      setError(TIME_UNAVAILABLE);
      return;
    }

    void startTimeDependent();
    void startMissionBackground();

    if (policy.mode === 'LISTING' && action === 'offer') {
      await orFailed(token, () => publishListing(domain, model, content, policy, token));
    } else {
      await searchListings(model, content, token, now);
    }
  }

  /** Whatever breaks while publishing ends the workflow: nothing is left hanging. */
  async function orFailed(token: symbol, publish: () => Promise<void>) {
    try {
      await publish();
    } catch (err) {
      console.warn('[Orchestrator] Publishing failed:', err);
      if (activeWorkflowToken === token) setError('Failed to publish.');
    }
  }

  // ─── Publishing: a slot, and the way back ────────────────────────

  /**
   * Asks what the own slots of this class hold, before one of them is taken. Without a complete answer nothing is
   * published and the error is set. False: not to be published, or the workflow is not this one any more.
   */
  async function checkOwnSlots(cls: EntityClass, token: symbol): Promise<boolean> {
    const now = await getNow();
    if (activeWorkflowToken !== token) return false;

    if (now === null) {
      setError(TIME_UNAVAILABLE);
      return false;
    }

    await runSweep();
    setBusyText(`Checking your active ${cls}s…`);

    const own = slotIds(cls).map((dTag) => ({ author: ownPubkey(), dTag }));
    const asked = await askSlots(kindOf(cls), own, horizonSecs(now, kindOf(cls)));

    if (activeWorkflowToken !== token) return false;
    setBusyText(null);

    if (!asked.complete) {
      setError(`Couldn’t check your active ${cls}s, so nothing was published. Try again.`);
      return false;
    }

    return true;
  }

  /** The first own slot of the class that nothing occupies; null: every one is, and the error is set. */
  function takeSlot(cls: EntityClass, now: number): string | null {
    const records = cls === 'listing' ? [...cachedListings.values()] : Object.values(get(appStore).missions);

    const slot = freeSlot(
      cls,
      new Set([
        ...records.filter((r) => r.author === ownPubkey() && r.expiresAt > now).map((r) => r.dTag),
        ...live.pendingSlots(kindOf(cls)),
      ]),
    );

    if (slot === null) {
      setError(`You already have ${LIMITS[cls]} active ${cls}s, the most allowed at once. Delete one first.`);
    }

    return slot;
  }

  /**
   * Sends one of our own listings or missions. What undoes it is in the outbox before anything is sent. It is
   * published once every section of relays said OK, and undone if one did not; then it is asked back and taken
   * in like anything else a relay delivers. False: not published, or the workflow is not this one any more.
   */
  async function publishOwn(
    input: ReplaceableEventInput & { kind: number },
    uid: string,
    undo: { tags: string[][]; content: string },
    title: string,
    token: symbol,
    notConfirmed: string,
    timeoutMs: number,
  ): Promise<boolean> {
    const event = client!.signReplaceable(input);
    const rollback = client!.signReplaceable({ ...undo, dTag: input.dTag, kind: input.kind, createdAt: input.createdAt + 1 });
    const id = `${client!.pubkey}:${input.dTag}`;

    await live.holdRollback(rollback, title);
    diagLine(`Publishing “${title}” (${input.dTag})`); // DIAG

    let accepted: string | null = null;

    try {
      accepted = await relays!.publish(event, (url) => noteConfirmedRelay(id, uid, url));
    } finally {
      await (accepted === null ? live.releaseRollback(rollback) : live.dropRollback(rollback));
    }

    if (activeWorkflowToken !== token) return false;

    if (accepted === null) {
      setError(notConfirmed);
      return false;
    }

    diagLine(`Published “${title}” (${input.dTag})`); // DIAG

    // It is published. What the echo meets is a matter of receiving, not of publishing.
    const relay = accepted;
    try {
      await client!.use(relay, async (line) => {
        const echo = await line.request({ kinds: [input.kind], ids: [event.id] }, timeoutMs);
        await ingestRaw(echo.events.map((raw) => ({ raw, relay, source: 'echo' as const })));
      });
    } catch (err) {
      console.warn('[Orchestrator] The published event could not be read back:', err);
    }

    return activeWorkflowToken === token;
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
  // LIVE mode (§2): live/liveMatch.ts decides, live/liveRuntime.ts carries
  // out. Here a ride is only started and the buttons are passed on.
  // ═══════════════════════════════════════════════════════════════════

  const live = createLiveRuntime({
    getClient: () => client,
    getRelays: () => relays!,
    ingestRaw,
    block: (pubkey) => pipeline.block(pubkey),
    timeUnavailable: TIME_UNAVAILABLE,
    noRelay: NO_RELAY,
    onBusyChange: (busy) => (busy ? pauseMissionBackground() : void startMissionBackground()),
  });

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
   * delete works. The random number of the entry is not an attribute.
   */
  async function findOwnDuplicateListing(
    domain: string,
    model: string,
    content: Record<string, any>,
    now: number,
  ): Promise<ListingRecord | null> {
    if (!client) return null;

    const own = client.pubkey;
    const fingerprint = canonicalize(content);

    const candidates = [...Object.values(get(appStore).listings), ...(await loadAllListings())];

    return (
      candidates.find(
        (r) =>
          r.author === own &&
          r.expiresAt > now &&
          r.domain === domain &&
          r.model === model &&
          canonicalize({ ...r.content, uid: undefined }) === fingerprint,
      ) ?? null
    );
  }

  async function publishListing(
    domain: string,
    model: string,
    content: Record<string, any>,
    policy: ListingModelPolicy,
    token: symbol,
  ) {
    if (!client) return;

    if (!(await checkOwnSlots('listing', token))) return;

    const now = await getNow();

    if (activeWorkflowToken !== token) return;

    if (now === null) {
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

    // Same offer already published and synced? Then don't publish it again.
    const duplicate = await findOwnDuplicateListing(domain, model, publishedContent, now);

    if (activeWorkflowToken !== token) return;

    if (duplicate) {
      setError('You already published this offer.');
      return;
    }

    const dTag = takeSlot('listing', now);

    if (dTag === null) return;

    const createdAt = await stampFor(LISTING_KIND, dTag);

    if (activeWorkflowToken !== token) return;

    if (createdAt === null) {
      setError(TIME_UNAVAILABLE);
      return;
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

    const uid = crypto.randomUUID();
    publishedContent.uid = uid;

    // Findable by the on-site search (`listing-<model>` + geohash) unless it
    // is online only; findable by the online search (`listing-online-<model>`)
    // unless it is in person only. A `both` listing is findable by both.
    const interactionMode = publishedContent.interactionMode as InteractionMode;
    const onSite = interactionMode !== 'online';
    const online = interactionMode !== 'in_person';

    const tags: string[][] = [
      ['domain', domain],
      ['model', model],
      ['expiration', String(expiration.expiresAt)],
      // The combined tag a search filters by: category, AnyPay, destination and day in one.
      ...offerSearchValues(publishedContent).map((value) => ['m', value]),
    ];

    if (onSite) {
      tags.push(['t', `listing-${model}`]);
    }

    if (online) {
      tags.push(['t', `listing-online-${model}`]);
    }

    const location = extractStartCoordinate(publishedContent.location as LocationValue | undefined);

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

    const input = { dTag, kind: LISTING_KIND, tags, content: JSON.stringify(publishedContent), createdAt };
    const undo = { tags: tombstoneTags(LISTING_KIND, createdAt + 1), content: '' };

    const published = await publishOwn(
      input,
      uid,
      undo,
      publishedContent.title,
      token,
      'Failed to publish — not enough relays confirmed it.',
      LISTING_QUERY_TIMEOUT_MS,
    );

    if (!published) return;

    endWorkflow();

    // Show the person what they just published: fly to it if it has a place
    // (an online-only listing has none), and open its details.
    const record = cachedListings.get(`${client.pubkey}:${dTag}`);

    if (record) {
      openRecord(record, {
        fly: interactionMode !== 'online' && !!record.location,
        temporary: false,
      });
    }
  }

  // ═══════════════════════════════════════════════════════════════════
  // LISTING search — snapshots over the local cache
  // ═══════════════════════════════════════════════════════════════════

  /** The oldest `created_at` a live entry of this kind can have: the rules (SharedValidationRules.ts) let nothing live longer after it. */
  function horizonSecs(now: number, kind = LISTING_KIND): number {
    return now - (kind === MISSION_KIND ? MISSION_TTL_DAYS : ABSOLUTE_MAX_VALIDITY_DAYS) * 86400;
  }

  function ownPubkey(): string {
    return client?.pubkey ?? '';
  }

  /** What is loaded completely for the segment the list looks at. Loading the wider cell also loads everything inside the nearby cell, so nearby inherits it. */
  function coverageOf(s: ListingSearchSession): Interval[] {
    const own = coverage[segmentKey(s)] ?? [];

    if (s.mode === 'map' && s.scope === 'nearby') {
      return unionIntervals(own, coverage[segmentKey(s, 'wider')] ?? []);
    }

    return own;
  }

  function addCoverage(s: ListingSearchSession, from: number, to: number, now: number) {
    const key = segmentKey(s);

    coverage = { ...coverage, [key]: addInterval(coverage[key] ?? [], from, to) };

    void saveCoverageSegment(key, coverage[key], horizonSecs(now));
  }

  function areaLabelOf(s: ListingSearchSession): string {
    if (s.mode === 'online') return 'Online · worldwide';
    return s.scope === 'nearby' ? 'Nearby · ~5 km' : 'Wider area · ~40 km';
  }

  /** Fills the list from the cache and redraws the map to the caller's own listings plus (map search) the matching ones. */
  function rebuildListingView(s: ListingSearchSession, now: number) {
    s.viewIds = new Set();

    for (const record of cachedListings.values()) {
      if (
        record.expiresAt > now &&
        !s.unchecked.has(record.id) &&
        matchesSearch(record, s)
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

    setListings(drawn);
  }

  async function publishListingView() {
    const now = await getNow();
    const s = listingSession;

    if (!s) {
      appStore.update((st) => (st.listingView ? { ...st, listingView: null } : st));
      return;
    }

    if (now === null) return;

    const covered = coverageOf(s);
    const gaps = findGaps(covered, horizonSecs(now));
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
      void publishListingView();
    });
  }

  interface ListingFetchOutcome {
    /** At least one relay answered. */
    reached: boolean;
  }

  const showAsking = (done: number, total: number) => setAsking({ done, total });

  /**
   * Loads one page — the newest `LISTING_PAGE_LIMIT` per relay — of the time
   * between `since` and `until` (omitted = up to now) and records what that
   * proves as covered. In two rounds: first, at the same time, the new page
   * and what is now on the slots of the stored listings of this list (they are
   * shown only after that); then the same question about the new ones. The
   * missions wait meanwhile. Returns null if the workflow was aborted meanwhile.
   */
  async function fetchListingPage(
    s: ListingSearchSession,
    token: symbol,
    now: number,
    since = 0,
    until?: number,
  ): Promise<ListingFetchOutcome | null> {
    if (!relays) return null;

    const stop = new AbortController();
    listingStop?.abort();
    listingStop = stop;
    pauseMissionBackground();

    try {
      const stored = [...cachedListings.values()].filter(
        (r) => r.expiresAt > now && !s.checked.has(r.id) && matchesSearch(r, s),
      );

      s.unchecked = new Set(stored.map((r) => r.id));
      rebuildListingView(s, now);
      void publishListingView();

      await runSweep();

      const floor = Math.max(since, horizonSecs(now));
      const base = searchFilter(s);

      const [slots, asked] = await Promise.all([
        askSlots(LISTING_KIND, stored, horizonSecs(now), { signal: stop.signal }),
        relays.ask(
          async (line) => {
            let answered = true;
            const run = await runRelayPages(relayPage(line, LISTING_QUERY_TIMEOUT_MS, () => (answered = false)), base, {
              since: floor,
              until,
              limit: LISTING_PAGE_LIMIT,
              maxPages: 1,
              confirmShortPages: true,
              shouldStop: () => activeWorkflowToken !== token,
            });
            return { answered: answered && run.complete, value: run };
          },
          { signal: stop.signal, onProgress: showAsking, timeoutMs: LISTING_QUERY_TIMEOUT_MS },
        ),
      ]);

      if (activeWorkflowToken !== token) return null;

      // Only what was answered counts as checked; the rest is asked again on the next fetch.
      if (slots.complete) for (const r of stored) s.checked.add(r.id);
      s.unchecked = new Set();
      rebuildListingView(s, now);

      // Every relay of a section holds only its share: the stretch is loaded once all of them have answered.
      if (asked.complete) {
        const claim = combineClaims(asked.values.map((run) => claimFromRun(run, floor, until, now)));

        if (claim) addCoverage(s, claim[0], claim[1], now);

        // Only the newest page counts as "loaded". Gap fetches never touch the entry.
        if (until === undefined) s.fetched[areaKey(s)] = { at: now * 1000 };
      }

      await publishListingView();

      const asking = new Set(stored.map((r) => r.id));
      const fresh = [...s.viewIds]
        .filter((id) => !s.checked.has(id) && !asking.has(id))
        .map((id) => cachedListings.get(id))
        .filter((r): r is ListingRecord => !!r);

      const second = await askSlots(LISTING_KIND, fresh, horizonSecs(now), { signal: stop.signal, onProgress: showAsking });

      if (activeWorkflowToken !== token) return null;

      if (second.complete) for (const r of fresh) s.checked.add(r.id);

      await publishListingView();

      return { reached: asked.reached || slots.reached };
    } finally {
      if (listingStop === stop) {
        listingStop = null;
        setAsking(null);
        void startMissionBackground();
      }
    }
  }

  /** Message for the status pill when no relay answered. */
  function fetchStatusPatch(outcome: ListingFetchOutcome): Partial<AppState> {
    return outcome.reached ? {} : { lastError: NO_RELAY };
  }

  async function searchListings(
    model: string,
    content: Record<string, any>,
    token: symbol,
    now: number,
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
      content,
      scope: 'nearby',
      cell5,
      cell4: cell5.slice(0, 4),
      viewIds: new Set(),
      unchecked: new Set(),
      checked: new Set(),
      fetched: {},
    };

    listingSession = session;
    listingWorkflowToken = token;

    const outcome = await fetchListingPage(session, token, now);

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

    const now = await getNow();

    if (now === null) {
      setError(TIME_UNAVAILABLE);
      return;
    }

    const outcome = await fetchListingPage(session, token, now, lo, hi);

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

    const now = await getNow();

    if (now === null) {
      setError(TIME_UNAVAILABLE);
      return;
    }

    session.scope = scope;

    // An area looked at for the first time in this search gets its newest page.
    if (!session.fetched[areaKey(session)]) {
      const outcome = await fetchListingPage(session, token, now);

      if (outcome === null) return;

      endWorkflow(fetchStatusPatch(outcome));
      return;
    }

    rebuildListingView(session, now);
    void publishListingView();
    endWorkflow();
  }

  /** Ends the search session: the list closes. Markers of a map search stay (until the next search or another category or model); a temporary marker goes with it. */
  function closeListingSession() {
    listingStop?.abort();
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

  /** Another category or model: the search is over, and what it found leaves the map. */
  function endListingSearch() {
    closeListingList();
    setListings(Object.fromEntries(Object.entries(get(appStore).listings).filter(([, l]) => l.author === ownPubkey())));
  }

  /** A row of the list was clicked: show the listing — and fly to it if it has a place. A listing that is not on the map gets a marker that lives as long as its panel. */
  function openFromList(id: string) {
    const record = cachedListings.get(id);

    if (!record) return;

    openRecord(record, {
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
    dropRecord(id);
    scheduleListingViewPublish();
  }

  /**
   * Deletes everything expired from the database (dbSweep.ts), then drops
   * the deleted listings and missions from memory as well. The database is
   * cleaned first, so memory never shows less than the database still holds.
   * Runs every SWEEP_INTERVAL_MS and before anything is fetched or published.
   */
  async function runSweep() {
    try {
      const now = await getNow();
      if (now === null) return;

      for (const url of await pipeline.releaseExpiredRelays()) client?.unblockRelay(url);

      const removed = await sweepExpired(now);

      for (const id of removed.listings) forgetListing(id);
      for (const id of removed.missions) dropRecord(id);
    } catch (err) {
      console.warn('[Orchestrator] Cleanup of expired records failed:', err);
    }
  }

  /** A listing the pipeline has taken in: into the list if the current search asks for it (and, for a map search, onto the map); the caller's own are always on the map. */
  function adoptListing(record: ListingRecord) {
    const s = listingSession;
    const inView = !!s && !s.unchecked.has(record.id) && matchesSearch(record, s);

    if (inView) s!.viewIds.add(record.id);
    else s?.viewIds.delete(record.id);

    if (record.author === ownPubkey() || (inView && s!.mode === 'map')) putRecord(record);
    else noteRecord(record);

    scheduleListingViewPublish();
  }

  // ═══════════════════════════════════════════════════════════════════
  // Mission mode
  // ═══════════════════════════════════════════════════════════════════

  /** The form hears what became of it, also when it is refused before anything starts. */
  async function publishMission(payload: MissionSubmission, nonce: number) {
    let saved = false;

    try {
      if (!client) {
        setError('Not connected yet — try again in a moment.');
      } else if (activeWorkflowToken) {
        rejectWhileBusy('mission');
      } else {
        const token = beginWorkflow(true);
        await orFailed(token, async () => {
          saved = await sendMission(payload, token);
        });
      }
    } finally {
      finishMissionSave(nonce, saved);
    }
  }

  /** The event of one version of a mission. */
  function missionInput(
    dTag: string,
    uid: string,
    mission: Pick<MissionSubmission, 'title' | 'description' | 'lanes' | 'location'>,
    createdAt: number,
  ) {
    const tags: string[][] = [
      ['t', 'mission'],
      ['expiration', String(missionExpiration(createdAt))],
    ];

    if (mission.location.kind === 'point') {
      tags.push(['g', encode(mission.location.latitude, mission.location.longitude, LIVE_G6_PRECISION)]);
    }

    const content = JSON.stringify({
      title: mission.title,
      description: mission.description,
      lanes: mission.lanes,
      location: mission.location,
      uid,
    });

    return { dTag, kind: MISSION_KIND, tags, content, createdAt };
  }

  async function sendMission(payload: MissionSubmission, token: symbol): Promise<boolean> {
    if (!client) return false;

    if (!(await checkOwnSlots('mission', token))) return false;

    const now = await getNow();

    if (activeWorkflowToken !== token) return false;

    if (now === null) {
      setError(TIME_UNAVAILABLE);
      return false;
    }

    // An edit keeps slot and random number. The mission may have run out or been deleted meanwhile: then it adds one.
    const held = payload.edit ? get(appStore).missions[payload.edit.id] : undefined;
    const previous =
      held && held.uid === payload.edit!.uid && held.expiresAt > now && !live.isDeleting(MISSION_KIND, held.author, held.dTag)
        ? held
        : undefined;

    const dTag = previous ? previous.dTag : takeSlot('mission', now);

    if (dTag === null) return false;

    const createdAt = await stampFor(MISSION_KIND, dTag);

    if (activeWorkflowToken !== token) return false;

    if (createdAt === null) {
      setError(TIME_UNAVAILABLE);
      return false;
    }

    const uid = previous?.uid ?? crypto.randomUUID();
    const input = missionInput(dTag, uid, payload, createdAt);
    const undo = previous
      ? missionInput(dTag, uid, { ...previous.content, location: previous.location }, createdAt + 1)
      : { tags: tombstoneTags(MISSION_KIND, createdAt + 1), content: '' };

    const published = await publishOwn(
      input,
      uid,
      undo,
      payload.title,
      token,
      'Failed to publish mission — not enough relays confirmed it.',
      MISSION_QUERY_TIMEOUT_MS,
    );

    if (!published) return false;

    endWorkflow();

    // Fly to the mission and open its details.
    const record = get(appStore).missions[`${client.pubkey}:${dTag}`];

    if (record) {
      openRecord(record, { fly: true, temporary: false });
    }

    return true;
  }

  /**
   * One relay's missions since `since`, newest first, page by page: each page
   * asks for the events up to `until` (the oldest `created_at` of the previous
   * page), and the walk ends when a page brings no event that this relay hasn't
   * delivered already and is shorter than the page limit. A full page of events
   * already seen means one second holds more events than a page: that second is
   * fetched whole before the walk moves on (see pagedQuery.ts). This assumes the
   * relay answers at least the page limit per request; a relay capped below it
   * can still cut a burst within one second short.
   */
  function walkMissions(line: RelayLine, since: number, stop: AbortSignal, unanswered: () => void) {
    return runRelayPages(
      relayPage(line, MISSION_QUERY_TIMEOUT_MS, unanswered),
      buildFilter({ kinds: [MISSION_KIND], tags: { t: ['mission'] } }),
      {
        since,
        limit: MISSION_SYNC_PAGE_LIMIT,
        maxPages: Infinity,
        shouldStop: () => destroyed || stop.aborted,
      },
    );
  }

  /**
   * One sync, in this order: what is on the slots of the missions we hold; the
   * missions published since the last complete sync (the first: all of the last
   * MISSION_TTL_DAYS), minus a safety overlap; what is on the slots of those.
   * The time is only remembered once all three were answered completely.
   */
  async function syncMissions() {
    if (!relays || destroyed || missionStop) return;

    const stop = new AbortController();
    missionStop = stop;

    try {
      const now = await getNow();
      if (now === null || stop.signal.aborted) return;

      await runSweep();

      const windowStart = horizonSecs(now, MISSION_KIND);
      const held = Object.values(get(appStore).missions);
      const known = await askSlots(MISSION_KIND, held, windowStart, { signal: stop.signal });

      if (stop.signal.aborted) return;

      const last = recall('missionsSyncedAt');
      const since = last === undefined ? windowStart : Math.max(windowStart, last - MISSION_SYNC_OVERLAP_SECS);

      const asked = await relays.ask(
        async (line) => {
          let answered = true;
          const run = await walkMissions(line, since, stop.signal, () => (answered = false));
          return { answered: answered && run.complete, value: null };
        },
        { signal: stop.signal, timeoutMs: MISSION_QUERY_TIMEOUT_MS },
      );

      if (stop.signal.aborted) return;

      const before = new Set(held.map((m) => m.id));
      const fresh = Object.values(get(appStore).missions).filter((m) => !before.has(m.id));
      const checked = await askSlots(MISSION_KIND, fresh, windowStart, { signal: stop.signal });

      const complete = known.complete && asked.complete && checked.complete;
      if (!stop.signal.aborted) diagLine(`Missions synced: ${fresh.length} new${complete ? '' : ', not every relay answered'}`); // DIAG
      if (!stop.signal.aborted && complete) remember('missionsSyncedAt', now);
    } catch (err) {
      console.warn('[Orchestrator] Mission sync failed:', err);
    } finally {
      if (missionStop === stop) {
        missionStop = null;
        missionDueAt = performance.now() + MISSION_SYNC_INTERVAL_MS;
        void startMissionBackground();
      }
    }
  }

  /** Arms the next mission sync, when it is due. Does nothing during a LIVE ride or a listing search. */
  function startMissionBackground() {
    if (destroyed || !missionWorkReady || missionStop || listingStop || live.isBusy()) return;

    clearTimeout(missionTimer);
    missionTimer = setTimeout(() => void syncMissions(), Math.max(0, missionDueAt - performance.now()));
  }

  /** A LIVE ride or a listing search has the phone's attention: a running sync is ended and its connections let go. */
  function pauseMissionBackground() {
    clearTimeout(missionTimer);
    missionStop?.abort();
    missionStop = null;
  }

  /** What is on the caller's own slots: whatever this device missed. Once per start; again after a failure. */
  async function fetchOwnEntries(failures = 0) {
    const now = await getNow();
    if (destroyed || !client) return;

    let complete = false;

    try {
      if (now !== null) {
        const results = await Promise.all(
          (['listing', 'mission'] as const).map((cls) =>
            askSlots(
              kindOf(cls),
              slotIds(cls).map((dTag) => ({ author: ownPubkey(), dTag })),
              horizonSecs(now, kindOf(cls)),
            ),
          ),
        );
        complete = results.every((r) => r.complete);
      }
    } catch (err) {
      console.warn('[Orchestrator] The own entries could not be fetched:', err);
    }

    if (complete || destroyed) return;

    ownFetchTimer = setTimeout(
      () => void fetchOwnEntries(failures + 1),
      Math.min(OWN_FETCH_RETRY_BASE_MS * 2 ** failures, OWN_FETCH_RETRY_MAX_MS),
    );
  }

  // ─── Connections after a break ──────────────────────────────────────

  /** Set once relays may be connected (the blocked ones and the stored list are known by then). */
  let relaysStarted = false;

  /** Back online, or the app back on screen: an open connection may be dead without saying so, so all are let go and the ones a ride keeps are built anew. */
  function rebuildConnections() {
    if (relaysStarted) client?.reconnectAll();
  }

  function onOffline() {
    diagLine('Offline'); // DIAG
  }

  function onOnline() {
    diagLine('Back online'); // DIAG
    rebuildConnections();
    missionDueAt = 0;
    startMissionBackground();
  }

  function onVisibilityChange() {
    diagLine(document.hidden ? 'App in the background' : 'App on screen again'); // DIAG
    if (document.hidden) return;
    rebuildConnections();
    // Back on screen: what was lost in the background does not count.
    stopLostTimer();
    if (get(appStore).connectedRelays === 0 && live.isBusy()) startLostTimer();
  }

  // ═══════════════════════════════════════════════════════════════════
  // Lifecycle (§11)
  // ═══════════════════════════════════════════════════════════════════

  onMount(async () => {
    const { sk } = await getKeypair();

    client = new NostrClient(sk, {
      label: LABEL,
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

    // DIAG: counts from the first connection on
    diagAttach(client, cachedNow, {
      relays: () => get(appStore).relays.map((r) => r.url),
      scanBeacons,
      position: () => deviceLocation.position.latest(),
    });
    diagFollow(appStore); // DIAG
    client.onRelayCountChange(setConnectedRelays);

    client.onRelayFault((url, reason) => {
      void pipeline.reportRelayFault(url, reason);
    });

    relays = createRelays({
      client,
      ingest: (items) => ingestRaw(items),
      blocked: () => pipeline.blockedRelays(),
      onList: (list) => {
        setRelayList(list);
        reportRelays(list.map((r) => r.url));
      },
    });
    client.onRelayDown(relays.down);

    // Relays blocked earlier stay blocked, also across a restart, until their 24 hours are over.
    try {
      await pipeline.init();
      for (const url of pipeline.blockedRelays()) client.blockRelay(url);
    } catch (err) {
      console.warn('[Orchestrator] Blocked relays could not be loaded:', err);
    }

    await relays.load();
    relaysStarted = true;

    // A LIVE session that was running comes first.
    await live.restore();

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

        const now = await getNow();
        if (now === null) return;

        timeDependentStarted = true;

        // Expired records are removed from the database before anything is read from it.
        await runSweep();
        sweepTimer = setInterval(() => void runSweep(), SWEEP_INTERVAL_MS);

        const cached =
          await loadAllListings();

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

        coverage = await loadCoverage(horizonSecs(now));

        // Only the caller's own listings are on the map after a start; anyone
        // else's appear through a search.
        for (const record of cachedListings.values()) {
          if (record.author === client.pubkey) putRecord(record);
        }

        const cachedMissions =
          await loadAllMissions();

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

          putRecord(mission);
        }

        // A deep link is resolved only now (see the statement below startTimeDependent).
        recordsLoaded = true;

        missionWorkReady = true;
        startMissionBackground();
        void fetchOwnEntries();
        void sendBeacon();
        void relays!.syncRelayEvents().catch((err) => console.warn('[Orchestrator] The relay events could not be synced:', err));


      } catch (err) {
        timeDependentStarted = false;
        console.warn('[Orchestrator] Startup could not finish:', err);
      } finally {
        timeDependentStarting = null;
      }
    })();

    return timeDependentStarting;
  }

  // Every link in `$appStore.deepLink` (the one of the URL, one handed over by a second window, or a pasted one) is opened once,
  // and only after the Nostr client exists and the local records are loaded: what it fetches is then judged against
  // what we already hold.
  let recordsLoaded = false;
  let fetchedLink: DeepLink | null = null;
  $: if (recordsLoaded && $appStore.deepLink && $appStore.deepLink !== fetchedLink) {
    fetchedLink = $appStore.deepLink;
    void openLink(fetchedLink);
  }

  // A link that came in (the address, a second window, a pasted text) opens once it is known whether a ride runs.
  // (App.svelte lets links in only after the first-run tour.)
  $: if ($appStore.pendingLink && $appStore.liveRestored) settlePendingLink();

  onDestroy(() => {
    stopLostTimer();
    // A running LIVE session is not ended by the page going away: it is stored and picked up again.
    live.destroy();

    destroyed = true;
    pauseMissionBackground();
    listingStop?.abort();
    clearTimeout(ownFetchTimer);
    clearInterval(sweepTimer);
    relays?.stop();

    client?.disconnect();
  });
</script>

<svelte:window on:online={onOnline} on:offline={onOffline} />
<svelte:document on:visibilitychange={onVisibilityChange} />
