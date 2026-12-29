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
  // 'delete', 'importKey' and the deep link in `$appStore.deepLink` (fetches
  // one specific replaceable resource by author + d-tag if it isn't already
  // known) are each their own small isolated operation rather than a bounded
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
  import { reportRelays } from './shared/shell';
  import {
    LIVE_G6_PRECISION,
  } from './live/liveMatch';
  import {
    getModelPolicy,
    ABSOLUTE_MAX_VALIDITY_DAYS,
    DELETION_TAG_VALUE,
    LIMITS,
    LISTING_KIND,
    LIVE_KIND,
    MISSION_KIND,
    MISSION_TTL_DAYS,
    listingExpiration,
    missionExpiration,
    remainingSlots,
    tombstoneExpiration,
    zonedFromLocalDateTime,
    deviceTimeZone,
    type ListingModelPolicy,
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
    setConnecting,
    setAsking,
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
  import { createRelays, type RelaysApi } from './orchestrator/relays';
  import { recall, remember } from './orchestrator/deviceStore';
  import { sweepExpired, SWEEP_INTERVAL_MS } from './orchestrator/dbSweep';
  import { isInteractionMode, type LocationValue } from './hexmenu/domains';
  import { createLiveRuntime, type IngestHooks } from './live/liveRuntime';
  import { LIVE_OFFLINE_NOTICE_SECS } from './live/liveTimings';
  import { diagAttach, diagLine } from './live/liveDiag'; // DIAG
  // ─── Tuning constants (orchestrator's own policy, not infrastructure) ──

  const LISTING_SEARCH_PRECISION_INITIAL = 5;
  const LISTING_QUERY_TIMEOUT_MS = 15_000;
  /** A listing search shows the newest N listings per relay; older ones come page by page through the gap buttons. */
  const LISTING_PAGE_LIMIT = 100;
  /** Listings per tombstone question (one filter). */
  const LISTING_TOMBSTONE_BLOCK = 100;
  /** A search that reached no relay is tried once more after this. */
  const SEARCH_RETRY_MS = 5_000;

  const MISSION_QUERY_TIMEOUT_MS = 20_000;

  /** Mission sync pages are requested newest-first and walk backwards through `until`. A relay may answer with fewer events than this (its own cap) — the sync keeps going until a page brings nothing new. */
  const MISSION_SYNC_PAGE_LIMIT = 100;
  /** How far into the past a mission sync reaches beyond the last complete one, to absorb the clock skew of other clients and late propagation. */
  const MISSION_SYNC_OVERLAP_SECS = 3600;
  /** Missions are asked for at app start and then this often. */
  const MISSION_SYNC_INTERVAL_MS = 5 * 60_000;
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
        void publishMission(request.mission);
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

  // A deep link (author + d-tag + domain) in `$appStore.deepLink` is fetched and brought into the Store if it isn't
  // already known — the network-side half of opening a deep link (cesium/EntityLayer.svelte does the Store-side half:
  // selecting it once present, across both listings and missions). The URL's domain segment decides the kind
  // (`mission` → MISSION_KIND, any other domain → LISTING_KIND); the fetched event then goes through the normal
  // receive pipeline (ingestRaw) — not a second discovery mechanism.
  // When the link is fetched: see the statement below startTimeDependent.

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
    /** Ids whose tombstone question every relay asked has answered in this session. Asked again, on the next fetch, until then. */
    checked: Set<string>;
    /** When the newest page of an area was last answered completely by every relay asked (epoch ms). No entry means the area is not loaded yet in this search — switching to it tries again. */
    fetched: Record<string, { at: number }>;
    /** The one section of relays this search asks, picked at random. */
    section: number;
  }

  let listingSession: ListingSearchSession | null = null;
  /** The workflow token of the listing workflow the open list started, so closing the list only aborts its own work. */
  let listingWorkflowToken: symbol | null = null;

  /** Ends what the running search is waiting for on the relays. */
  let listingStop: AbortController | null = null;

  // ─── Mission sync — asked for at app start and every few minutes ──
  //
  // No standing subscription: the missions and their tombstones since the
  // last complete sync are asked for, from one section. It pauses during a
  // LIVE ride and during a listing search. A mission tombstone only has to
  // outlive the longest-lived copy of what it retires — see
  // tombstoneExpiration() in SharedValidationRules.ts. The tombstones of
  // listings are asked for by the search that shows them (see
  // fetchTombstonesFor), and the caller's own entries come with
  // fetchOwnEntries.

  /** The startup finished: the missions may be asked for. */
  let missionWorkReady = false;
  let missionTimer: ReturnType<typeof setTimeout> | undefined;
  let missionStop: AbortController | null = null;
  /** When the next sync is due (performance.now). */
  let missionDueAt = 0;
  let ownFetchTimer: ReturnType<typeof setTimeout> | undefined;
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
    fetchAuthorEvents: (pubkey, now) => fetchAuthorEvents(pubkey, now),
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

  /** Events per page and pages at most when the pipeline asks the relays for everything one pubkey holds. */
  const AUTHOR_FETCH_PAGE_LIMIT = 100;
  const AUTHOR_FETCH_MAX_PAGES = 5;

  /**
   * Everything one pubkey has published that counts towards the limits
   * (listings, missions, their tombstones, LIVE claims), from the relays of
   * one section, for the pipeline's rate-limit check and for the own entries.
   * Capped: a pubkey with a flood of events does not make the check endless —
   * it is over the limit long before the cap. True if every relay asked has
   * answered everything.
   */
  async function fetchAuthorEvents(pubkey: string, now: number): Promise<boolean> {
    if (!relays) return false;

    const base = buildFilter({ kinds: [LISTING_KIND, MISSION_KIND, LIVE_KIND], authors: [pubkey] });

    // Each relay's answer is run through the pipeline (relayPage) before the next page is asked for,
    // so what one relay claims can never take the place of what another really delivered.
    const asked = await relays.ask(relays.ofSection(relays.section()), async (line) => {
      let answered = true;
      const run = await runRelayPages(relayPage(line, LISTING_QUERY_TIMEOUT_MS, () => (answered = false)), base, {
        since: horizonSecs(now),
        limit: AUTHOR_FETCH_PAGE_LIMIT,
        maxPages: AUTHOR_FETCH_MAX_PAGES,
        shouldStop: () => destroyed,
      });
      return { answered, value: run.complete };
    });

    return asked.complete && asked.values.every(Boolean);
  }

  /** Lower bound for the `created_at` of our next event for this id: strictly newer than the newest version we know, so edit/delete in the same second stay ordered on every relay. */
  function nextCreatedAt(id: string): number | undefined {
    const known = cachedListings.get(id)?.createdAt ?? get(appStore).missions[id]?.createdAt;
    return known === undefined ? undefined : known + 1;
  }

  const TIME_UNAVAILABLE =
    'The time could not be checked online right now, so nothing can be done that depends on it. Check your connection and try again.';
  const NO_RELAY = "Couldn't reach any relay — try again.";

  /** The validated time, but never older than the newest version we know of for `id`: an edit or a tombstone must be strictly newer than what it replaces. */
  async function stampFor(id: string): Promise<number | null> {
    const now = await getNow();
    if (now === null) return null;

    const next = nextCreatedAt(id);
    return next === undefined ? now : Math.max(now, next);
  }

  /**
   * Asks the relays what the caller has published and still counts, runs it
   * through the pipeline (so only verified events count, and tombstones and
   * expirations apply), and says whether one more of this class may be
   * published. The one that is about to be published does not count against
   * itself (an edit, or a second try). Sets the error and returns false if not.
   */
  async function checkPublishLimit(entityClass: 'listing' | 'mission', createdAt: number, dTag: string): Promise<boolean> {
    if (!client) return false;

    await fetchAuthorEvents(client.pubkey, createdAt);

    // Counted as every receiver will count: at the `created_at` of the event that is about to be signed.
    const active = await pipeline.activeEntities(client.pubkey, createdAt);

    const others = { ...active, [entityClass]: active[entityClass].filter((d) => d !== dTag) };

    if (remainingSlots(others, entityClass) > 0) return true;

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

  /**
   * Deletes one of the caller's own listings or missions (`id`: the
   * `${author}:${dTag}` shown in the store). It is gone here at once and
   * remembered as deleted: the pipeline keeps the marker, so no relay's answer
   * brings it back. The marker goes out through the outbox (liveRuntime.ts).
   * Not a workflow: nothing is waited for.
   */
  async function deleteOwn(id: string, entity: 'listing' | 'mission') {
    if (!client) return;

    const createdAt = await stampFor(id);

    if (createdAt === null) {
      // Not setError(): that would end a workflow that is running.
      appStore.update((s) => ({ ...s, lastError: TIME_UNAVAILABLE }));
      return;
    }

    const kind = entity === 'mission' ? MISSION_KIND : LISTING_KIND;
    const marker = client.signReplaceable({
      dTag: id.slice(id.indexOf(':') + 1),
      kind,
      tags: [['t', DELETION_TAG_VALUE], ['expiration', String(tombstoneExpiration(kind, createdAt))]],
      content: '',
      createdAt,
    });

    if (entity === 'mission') removeMissionFromStore(id);
    else forgetListing(id);

    await live.queueDelete(marker);
    await ingestRaw([{ raw: marker, source: 'echo' }]);
  }

  /**
   * Fetches the current version of one replaceable resource (author +
   * d-tag) and feeds it through the normal receive pipeline. The kind is
   * derived from the deep link's domain segment.
   */
  async function fetchEntityByDeepLink(link: DeepLink) {
    if (!relays) return;

    const isMission = link.domain === 'mission';

    const filter = {
      kinds: [isMission ? MISSION_KIND : LISTING_KIND],
      authors: [link.author],
      '#d': [link.dTag],
      limit: 1,
    };
    const timeoutMs = isMission ? MISSION_QUERY_TIMEOUT_MS : LISTING_QUERY_TIMEOUT_MS;

    // Asked like a search: all relays of one section.
    await askUntilReached(() =>
      relays!.ask(relays!.ofSection(relays!.section()), async (line) => {
        const answer = await line.request(filter, timeoutMs);
        await ingestRaw(answer.events.map((raw) => ({ raw, relay: line.url, source: 'deeplink' as const })));
        return { answered: answer.complete, value: null };
      }),
    );

    // Someone else's listing is cached but not on the map: show it the way a
    // list row does. (The caller's own are drawn, EntityLayer's deepLink finds them.)
    if (!isMission) {
      const record = cachedListings.get(`${link.author}:${link.dTag}`);

      if (record && !get(appStore).listings[record.id]) {
        openRecord(record, {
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
    if (live.isOpen()) {
      console.warn('[Orchestrator] Ignoring submit — a live ride is open.');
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

    // A LIVE ride is not a workflow: it has its own steps (live/liveRuntime.ts), buttons and messages (LiveView).
    if (policy.mode === 'LIVE') {
      const role = action === 'offer' ? 'provider' : 'requester';
      const started = live.start(role, effectiveModel, { ...content, anypay });
      // From here on the LiveView keeps the menu locked, and lets go as soon as the person leaves it.
      releaseSubmitLock();
      if (!(await started)) return;
      void startTimeDependent();
      void runSweepThrottled();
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
    void runSweepThrottled();
    void startMissionBackground();

    if (policy.mode === 'LISTING' && action === 'offer') {
      await orFailed(token, () => publishListing(domain, effectiveModel, anypay, content, policy, token));
    } else {
      await searchListings(effectiveModel, content, policy, token, now);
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

  /**
   * Sends one of our own listings or missions. It is published once every
   * section of relays said OK; then it is asked back and taken in like
   * anything else a relay delivers. False: not published, or the workflow is
   * not this one any more.
   */
  async function publishOwn(
    input: ReplaceableEventInput & { kind: number },
    token: symbol,
    notConfirmed: string,
    timeoutMs: number,
  ): Promise<boolean> {
    const event = client!.signReplaceable(input);
    const accepted = await relays!.publish(event);

    if (activeWorkflowToken !== token) return false;

    if (accepted === null) {
      setError(notConfirmed);
      return false;
    }

    // It is published. What the echo meets is a matter of receiving, not of publishing.
    try {
      await client!.use(accepted, async (line) => {
        const echo = await line.request({ kinds: [input.kind], ids: [event.id] }, timeoutMs);
        await ingestRaw(echo.events.map((raw) => ({ raw, relay: accepted, source: 'echo' as const })));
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
    forgetSeen: (ids) => pipeline.forget(ids),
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
   * delete works. The anypay options are not on ListingRecord and therefore
   * not part of the comparison.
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

    const createdAt = await getNow();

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

    const dTag = `listing-${crypto.randomUUID()}`;

    if (!(await checkPublishLimit('listing', createdAt, dTag))) return;

    if (activeWorkflowToken !== token) return;

    // Same offer already published and synced? Then don't publish it again.
    const duplicate = await findOwnDuplicateListing(domain, model, publishedContent, createdAt);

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

    const input = { dTag, kind: LISTING_KIND, tags, content: JSON.stringify(publishedContent), createdAt };

    if (!(await publishOwn(input, token, 'Failed to publish — not enough relays confirmed it.', LISTING_QUERY_TIMEOUT_MS))) return;

    endWorkflow();

    // Show the person what they just published: fly to it if it has a place
    // (an online-only listing has none), and open its details.
    const published = cachedListings.get(`${client.pubkey}:${dTag}`);

    if (published) {
      openRecord(published, {
        fly: interactionMode !== 'online' && !!published.location,
        temporary: false,
      });
    }
  }

  // ═══════════════════════════════════════════════════════════════════
  // LISTING search — snapshots over the local cache
  // ═══════════════════════════════════════════════════════════════════

  /** The oldest `created_at` a live listing can have: the rules (SharedValidationRules.ts) let nothing live longer than ABSOLUTE_MAX_VALIDITY_DAYS after its `created_at`. */
  function horizonSecs(now: number): number {
    return now - ABSOLUTE_MAX_VALIDITY_DAYS * 86400;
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

  function addCoverage(s: ListingSearchSession, from: number, to: number, now: number) {
    const key = segmentKey(s);

    coverage = { ...coverage, [key]: addInterval(coverage[key] ?? [], from, to) };

    void saveCoverageSegment(key, coverage[key], horizonSecs(now));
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
  function rebuildListingView(s: ListingSearchSession, now: number) {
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
    /** At least one relay answered. */
    reached: boolean;
  }

  /** One question to the relays for a search. One that reaches no relay says "Connecting…" and is asked once more. */
  async function askUntilReached<T extends { reached: boolean }>(ask: () => Promise<T>, stop?: AbortSignal): Promise<T> {
    let asked = await ask();

    if (!asked.reached && !stop?.aborted) {
      setConnecting(true);
      try {
        await new Promise((resolve) => setTimeout(resolve, SEARCH_RETRY_MS));
        if (!stop?.aborted) asked = await ask();
      } finally {
        setConnecting(false);
      }
    }

    return asked;
  }

  const showAsking = (done: number, total: number) => setAsking({ done, total });

  /**
   * Loads one page — the newest `LISTING_PAGE_LIMIT` per relay — of the
   * time between `since` and `until` (omitted = up to now) from every relay
   * of the search's section in parallel, records what that proves as
   * covered, and asks for the tombstones of whatever the list shows that
   * wasn't asked about yet. The missions wait meanwhile. Returns null if the
   * workflow was aborted meanwhile.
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
      const floor = Math.max(since, horizonSecs(now));
      const base = listingSegmentFilter(s);

      const asked = await askUntilReached(
        () =>
          relays!.ask(
            relays!.ofSection(s.section),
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
              return { answered, value: run };
            },
            { signal: stop.signal, onProgress: showAsking },
          ),
        stop.signal,
      );

      if (activeWorkflowToken !== token) return null;

      // Every relay of the section holds only its share: the stretch is loaded once all of them have answered.
      if (asked.complete && asked.values.every((run) => run.complete)) {
        const claim = combineClaims(asked.values.map((run) => claimFromRun(run, floor, until, now)));

        if (claim) addCoverage(s, claim[0], claim[1], now);

        // Only the newest page counts as "loaded". Gap fetches never touch the entry.
        if (until === undefined) s.fetched[areaKey(s)] = { at: now * 1000 };
      }

      await checkNewTombstones(s, token, now, stop.signal);

      if (activeWorkflowToken !== token) return null;

      await publishListingView();

      return { reached: asked.reached };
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

  /**
   * Asks the relays of the search's section which of these listings have been deleted and applies what it hears.
   * Returns the ids of the listings whose question every relay answered completely; the rest stays open.
   */
  async function fetchTombstonesFor(
    records: ListingRecord[],
    section: number,
    token: symbol,
    now: number,
    stop: AbortSignal,
  ): Promise<Set<string>> {
    const answeredIds = new Set<string>();

    if (!relays || records.length === 0) return answeredIds;

    const blocks = tombstoneBlocks(
      records.map((r) => ({ id: r.id, author: r.author, dTag: r.dTag })),
      {
        kind: LISTING_KIND,
        deletionTag: DELETION_TAG_VALUE,
        blockSize: LISTING_TOMBSTONE_BLOCK,
      },
    );
    const since = horizonSecs(now);

    const asked = await relays.ask(
      relays.ofSection(section),
      async (line) => {
        const complete = blocks.map(() => false);
        let answered = true;

        for (let b = 0; b < blocks.length; b++) {
          const run = await runRelayPages(relayPage(line, LISTING_QUERY_TIMEOUT_MS, () => (answered = false)), blocks[b].filter, {
            since,
            limit: LISTING_PAGE_LIMIT,
            maxPages: Infinity,
            shouldStop: () => destroyed || activeWorkflowToken !== token,
          });

          complete[b] = run.complete;

          // A relay that fails once is not asked the remaining blocks: one timeout, not one per block.
          if (!run.complete) break;
        }

        return { answered, value: complete };
      },
      { signal: stop, onProgress: showAsking },
    );

    blocks.forEach((block, b) => {
      if (!asked.complete || !asked.values.every((complete) => complete[b])) return;

      for (const key of block.keys) answeredIds.add(key.id);
    });

    return answeredIds;
  }

  /** Tombstone check for what the list shows — only the listings that came in since the last check, never the whole list again. */
  async function checkNewTombstones(s: ListingSearchSession, token: symbol, now: number, stop: AbortSignal) {
    const pending: ListingRecord[] = [];

    for (const id of s.viewIds) {
      if (s.checked.has(id)) continue;

      const record = cachedListings.get(id);

      if (record) pending.push(record);
    }

    // Only what was answered counts as checked; the rest is asked again on the next fetch.
    for (const id of await fetchTombstonesFor(pending, s.section, token, now, stop)) s.checked.add(id);
  }

  async function searchListings(
    model: string,
    content: Record<string, any>,
    _policy: ListingModelPolicy,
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
      categoryIds,
      scope: 'nearby',
      cell5,
      cell4: cell5.slice(0, 4),
      viewIds: new Set(),
      checked: new Set(),
      fetched: {},
      section: relays!.section(),
    };

    listingSession = session;
    listingWorkflowToken = token;

    // The cache answers first: what is already known is on screen at once.
    rebuildListingView(session, now);
    void publishListingView();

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

    rebuildListingView(session, now);
    void publishListingView();

    // An area looked at for the first time in this search gets its newest page.
    if (!session.fetched[areaKey(session)]) {
      const outcome = await fetchListingPage(session, token, now);

      if (outcome === null) return;

      endWorkflow(fetchStatusPatch(outcome));
      return;
    }

    endWorkflow();
  }

  /** Ends the search session: the list closes. Markers of a map search stay until the next search; a temporary marker goes with it. */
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
      const now = await getNow();
      if (now === null) return;

      for (const url of await pipeline.releaseExpiredRelays()) client?.unblockRelay(url);

      const removed = await sweepExpired(now);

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

  // ═══════════════════════════════════════════════════════════════════
  // Mission mode
  // ═══════════════════════════════════════════════════════════════════

  async function publishMission(payload: MissionSubmission) {
    if (!client) {
      setError('Not connected yet — try again in a moment.');
      return;
    }

    if (activeWorkflowToken) {
      rejectWhileBusy('mission');
      return;
    }

    const token = beginWorkflow(true);
    await orFailed(token, () => sendMission(payload, token));
  }

  async function sendMission(payload: MissionSubmission, token: symbol) {
    if (!client) return;

    const { dTag } = payload;

    const createdAt = await stampFor(`${client.pubkey}:${dTag}`);

    if (activeWorkflowToken !== token) return;

    if (createdAt === null) {
      setError(TIME_UNAVAILABLE);
      return;
    }

    // Also for an edit: the mission may have run out or been deleted meanwhile, and then it adds one.
    if (!(await checkPublishLimit('mission', createdAt, dTag))) return;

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

    const input = { dTag, kind: MISSION_KIND, tags, content, createdAt };

    if (!(await publishOwn(input, token, 'Failed to publish mission — not enough relays confirmed it.', MISSION_QUERY_TIMEOUT_MS))) return;

    endWorkflow();

    // Fly to the mission and open its details.
    const published = get(appStore).missions[`${client.pubkey}:${dTag}`];

    if (published) {
      openRecord(published, { fly: true, temporary: false });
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
   * One relay's missions, or their tombstones, since `since`, newest first,
   * page by page: each page asks for the events up to `until` (the oldest
   * `created_at` of the previous page), and the walk ends when a page brings
   * no event that this relay hasn't delivered already and is shorter than
   * the page limit. A full page of events already seen means one second
   * holds more events than a page: that second is fetched whole before the
   * walk moves on (see pagedQuery.ts). This assumes the relay answers at
   * least the page limit per request; a relay capped below it can still cut
   * a burst within one second short.
   *
   * A deleted mission is gone from the relay's mission list (its tombstone
   * replaced it), but a copy in our cache stays visible until the tombstone
   * reaches us — so the tombstones need the same page-by-page walk.
   */
  function walkMissions(line: RelayLine, mark: string, since: number, stop: AbortSignal, unanswered: () => void) {
    return runRelayPages(
      relayPage(line, MISSION_QUERY_TIMEOUT_MS, unanswered),
      buildFilter({ kinds: [MISSION_KIND], tags: { t: [mark] } }),
      {
        since,
        limit: MISSION_SYNC_PAGE_LIMIT,
        maxPages: Infinity,
        shouldStop: () => destroyed || stop.aborted,
      },
    );
  }

  /**
   * One sync: the first → everything of the last MISSION_TTL_DAYS; later →
   * only what is new since the last complete one (minus a safety overlap).
   * From all relays of one section. The time is only remembered once every
   * one of them has answered everything.
   */
  async function syncMissions() {
    if (!relays || destroyed || missionStop) return;

    const stop = new AbortController();
    missionStop = stop;

    try {
      const now = await getNow();
      if (now === null || stop.signal.aborted) return;

      const windowStart = now - MISSION_TTL_DAYS * 86400;
      const last = recall('missionsSyncedAt');
      const since = last === undefined ? windowStart : Math.max(windowStart, last - MISSION_SYNC_OVERLAP_SECS);

      const asked = await relays.ask(
        relays.ofSection(relays.section()),
        async (line) => {
          let answered = true;
          const unanswered = () => (answered = false);
          const complete =
            (await walkMissions(line, 'mission', since, stop.signal, unanswered)).complete &&
            (await walkMissions(line, DELETION_TAG_VALUE, since, stop.signal, unanswered)).complete;
          return { answered, value: complete };
        },
        { signal: stop.signal },
      );

      if (!stop.signal.aborted && asked.complete && asked.values.every(Boolean)) remember('missionsSyncedAt', now);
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

  /** The caller's own listings and missions, and what was deleted of them: whatever this device missed. Once per start; again after a failure. */
  async function fetchOwnEntries(failures = 0) {
    const now = await getNow();
    if (destroyed || !client) return;

    let complete = false;

    try {
      complete = now !== null && (await fetchAuthorEvents(client.pubkey, now));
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
    diagLine('Wieder online'); // DIAG
    rebuildConnections();
    missionDueAt = 0;
    startMissionBackground();
  }

  function onVisibilityChange() {
    diagLine(document.hidden ? 'App im Hintergrund' : 'App wieder im Vordergrund'); // DIAG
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

    diagAttach(client, cachedNow); // DIAG: counts from the first connection on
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

        // A deep link is resolved only now (see the statement below startTimeDependent).
        recordsLoaded = true;

        missionWorkReady = true;
        startMissionBackground();
        void fetchOwnEntries();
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

  // Every link in `$appStore.deepLink` (the one of the URL, one handed over by a second window, or a pasted one) is fetched once,
  // and only after the Nostr client exists and the local records are loaded: what it fetches is then judged against
  // what we already hold.
  let recordsLoaded = false;
  let fetchedLink: DeepLink | null = null;
  $: if (recordsLoaded && $appStore.deepLink && $appStore.deepLink !== fetchedLink) {
    fetchedLink = $appStore.deepLink;
    void fetchEntityByDeepLink(fetchedLink);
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
    relays?.stop();

    client?.disconnect();
  });
</script>

<svelte:window on:online={onOnline} on:offline={onOffline} />
<svelte:document on:visibilitychange={onVisibilityChange} />
