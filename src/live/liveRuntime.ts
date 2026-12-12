// The doing half of LIVE: it carries out what the machines (liveMatch.ts) decide.
//
//   relay event → ReceiveVerifyApply ┐
//   tap, timer, GPS ─────────────────┴→ dispatch() → stepLive() → actions → carried out here → Store → overlay, map
//
// It sends, subscribes, stores, keeps the one timer and writes the record the
// overlay shows. It decides nothing about the ride. The rest of the app is
// reached only through `LiveHost`.

import {
  DEFAULT_ENCRYPTED_KIND,
  buildFilter,
  type NostrClient,
  type NostrEvent,
  type NostrFilter,
  type SubscriptionHandle,
} from '../nostr';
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
  vehiclesOf,
  matchValuesOf,
  nextDeadline,
  restoreLive,
  partnerOf,
  type LiveState,
  type LiveInput,
  type LiveAction,
  type ClaimPurpose,
  type OutboxEntry,
} from './liveMatch';
import {
  LIVE_TTL_SECS,
  LIVE_DM_TTL_SECS,
  LIVE_POSITION_TTL_SECS,
  LIVE_END_TTL_SECS,
  LIVE_HEARTBEAT_RETRY_SECS,
  LIVE_OFFER_QUERY_TIMEOUT_MS,
  LIVE_ORDER_RETRY_MS,
  LIVE_TIMER_MIN_MS,
  LIVE_CLOCK_REFRESH_MS,
  LIVE_GPS_TIMEOUT_MS,
  LIVE_GPS_GIVE_UP_MS,
  LIVE_GPS_MAX_AGE_MS,
} from './liveTimings';
import {
  LIVE_KIND,
  POSITION_KIND,
  liveMessageExpiration,
} from '../orchestrator/SharedValidationRules';
import { appStore } from '../orchestrator/appStore';
import {
  type IngestItem,
  type IngestResult,
  type IngestSource,
} from '../orchestrator/ReceiveVerifyApply';
import {
  saveLiveSession as saveStoredLiveSession,
  clearLiveSession as clearStoredLiveSession,
  loadLiveSession as loadStoredLiveSession,
  loadLiveOrders,
  saveLiveOrders,
  type StoredLiveOrder,
} from './liveSessionStore';
import { acquireLiveLock, releaseLiveLock } from './liveLock';
import { createLiveWakeLock } from './wakeLock';
import { diagReset, diagInfo, diagClock, diagLine, diagConnected, diagFrame } from './liveDiag'; // DIAG

/** The hooks the pipeline's results go to. */
export interface IngestHooks {
  live?: (result: Extract<IngestResult, { status: 'live' }>) => void;
  message?: (result: Extract<IngestResult, { status: 'message' }>) => void;
  position?: (result: Extract<IngestResult, { status: 'position' }>) => void;
}

/** What LIVE needs from the app around it. */
export interface LiveHost {
  /** Null until the keys are loaded and the client exists. */
  getClient(): NostrClient | null;
  /** The validated time, asked afresh; null when it cannot be checked. */
  requireNow(): Promise<number | null>;
  /** The validated time carried forward since the last requireNow(). */
  nowSecs(): number;
  /** Runs relay events through ReceiveVerifyApply. */
  ingestRaw(items: IngestItem[], hooks: IngestHooks): Promise<unknown>;
  fromQuery(answer: { events: unknown[]; relays: string[] }, source: IngestSource): IngestItem[];
  /** The pipeline forgets the ids of a session that is over. */
  forgetSeen(ids: Iterable<string>): void;
  /** Shows an error to the person. */
  fail(message: string): void;
  timeUnavailable: string;
  releaseSubmitLock(): void;
  /** A ride started or stopped running: other background work yields to it. */
  onBusyChange(busy: boolean): void;
  isDestroyed(): boolean;
}

export type LiveButton = 'accept' | 'reject' | 'cancel' | 'done' | 'abort' | 'finish' | 'again' | 'pill';

export type LiveRuntimeApi = ReturnType<typeof createLiveRuntime>;

export function createLiveRuntime(host: LiveHost) {
  const { requireNow, nowSecs, ingestRaw, fromQuery, fail } = host;
  const publishTime = requireNow;

  /** `created_at` of the last claim we published per LIVE session: a status change within the second of a heartbeat must still be newer. */
  const liveLastCreatedAt = new Map<string, number>();

  /**
   * A LIVE ride that is running (searching, confirming or matched) has
   * precedence over every other workflow: nothing else is started until it
   * is over. Looking at the map stays possible.
   */
  function liveBusy(): boolean {
    return !!liveState && (liveState.status === 'searching' || liveState.status === 'confirming' || liveState.status === 'matched');
  }

  let liveWasBusy = false;
  /** The screen stays on while a ride runs (see live/wakeLock.ts). */
  const liveWakeLock = createLiveWakeLock();

  /** Called whenever the ride may have started or ended. */
  function reportBusy() {
    const busy = liveBusy();
    if (busy === liveWasBusy) return;
    liveWasBusy = busy;
    liveWakeLock.hold(busy);

    host.onBusyChange(busy);
  }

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

  /** The validated time for "40 s ago" (overlay and map): refreshed every few seconds, never read from the device clock. */
  function refreshLiveNow() {
    if (liveState) diagState(); // DIAG
    if (!liveState) return;
    try {
      const liveNow = nowSecs();
      appStore.update((s) => (s.liveNow === liveNow ? s : { ...s, liveNow }));
    } catch {
      // No validated time yet.
    }
  }
  const liveClock = setInterval(refreshLiveNow, LIVE_CLOCK_REFRESH_MS);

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
    const client = host.getClient();
    if (!client) return false;

    if (!(await acquireLiveLock(false, onLiveLockLost))) {
      fail('A live ride is open in another window.');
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
      fail(started.error);
      return false;
    }

    clearTimeout(liveRuntime.timer);
    liveState = started.state;
    diagReset(); // DIAG
    diagState(); // DIAG
    liveRuntime = {};
    void saveStoredLiveSession(liveState);
    reportBusy();
    runLiveActions(started.state.dTag, started.actions);
    return true;
  }

  /**
   * The position is read when a ride starts, not when it was chosen in the
   * menu: the rider's pickup and the driver's position. The destination stays.
   * Null without a position.
   */
  async function withCurrentPosition(content: Record<string, any>): Promise<Record<string, any> | null> {
    const pos = await devicePosition();
    if (!pos) return null;
    const here = { latitude: pos.lat, longitude: pos.lon };
    const location =
      content.location?.geometry === 'route' ? { ...content.location, from: here } : { geometry: 'point', point: here };
    return { ...content, location };
  }

  /** A new ride from the menu. */
  async function start(role: 'requester' | 'provider', model: string, content: Record<string, any>): Promise<boolean> {
    const current = await withCurrentPosition(content);
    if (!current) {
      fail('Your position is not available.');
      return false;
    }
    return startLiveSession(role, model, current);
  }

  /** Another window took the session over: this one lets go at once and ends nothing. */
  function onLiveLockLost() {
    stopLiveRuntime();
    liveState = null;
    reportBusy();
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
    while (now === null && !host.isDestroyed()) {
      await new Promise((r) => setTimeout(r, LIVE_HEARTBEAT_RETRY_SECS * 1000));
      now = await requireNow();
    }
    if (now === null || host.isDestroyed() || liveState) return;

    const step = restoreLive(stored, now);
    liveState = step.state;
    liveRuntime = {};
    appStore.update((s) => ({ ...s, liveElsewhere: false }));
    void saveStoredLiveSession(liveState);
    reportBusy();
    runLiveActions(liveState.dTag, step.actions);
    syncLiveSubs();
    armLiveTimer();
  }

  /** At the start: first a session that was running, then what an earlier one still has to tell its partner. */
  async function restore() {
    await restoreLiveSession();
    liveOrders = await loadLiveOrders();
    void flushLiveOrders();
    if (liveState) syncLiveStore();
  }

  async function restoreLiveSession() {
    const client = host.getClient();
    if (!client) return;

    const stored = await loadStoredLiveSession();
    if (!stored || host.isDestroyed()) return;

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
    const client = host.getClient();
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

  /**
   * THE ONE DOOR to the machine: taps, relay events (already checked by the
   * pipeline), the timer, GPS and the results of sending all come through
   * here. Inputs of a session that is gone or replaced are dropped.
   */
  function dispatch(dTag: string, input: LiveInput, now?: number) {
    if (!liveState || liveState.dTag !== dTag) return;
    const step = stepLive(liveState, input, now ?? nowSecs());
    liveState = step.state;
    // Stored before anything is done: whatever the actions start, a reload finds the state they started from.
    // A session that is over is not stored: it is host.isDestroyed() (action 'destroy').
    if (liveBusy()) void saveStoredLiveSession(liveState);
    runLiveActions(dTag, step.actions);
    syncLiveSubs();
    armLiveTimer();
    reportBusy();
  }

  /** Wakes the machine at its nearest deadline: one timer, replaced after every step, never stacked. */
  function armLiveTimer() {
    clearTimeout(liveRuntime.timer);
    liveRuntime.timer = undefined;
    if (!liveState) return;

    const next = nextDeadline(liveState);
    if (next === null) return;

    const dTag = liveState.dTag;
    const delayMs = Math.max(LIVE_TIMER_MIN_MS, (next - nowSecs()) * 1000);
    liveRuntime.timer = setTimeout(() => void liveTick(dTag), delayMs);
  }

  /** The timer fired: the time is asked for afresh (never taken from a stopwatch that may have stood still) and the machine looks at its deadlines. */
  async function liveTick(dTag: string) {
    const now = await requireNow();
    if (!liveState || liveState.dTag !== dTag) return;

    if (now === null) {
      dispatch(dTag, { type: 'clockLost' });
      // The deadline is overdue but cannot be judged: ask again in a moment instead of spinning.
      clearTimeout(liveRuntime.timer);
      liveRuntime.timer = setTimeout(() => void liveTick(dTag), LIVE_HEARTBEAT_RETRY_SECS * 1000);
    } else dispatch(dTag, { type: 'tick' }, now);
  }

  function runLiveActions(dTag: string, actions: LiveAction[]) {
    for (const action of actions) runLiveAction(dTag, action);
  }

  /** DIAG */
  function diagState() {
    const client = host.getClient();
    if (client) {
      client.onFrame = diagFrame;
      diagConnected(client.getConnectedRelayUrls());
    }
    const s = liveState;
    if (!s) return;
    diagInfo('Rolle', s.role === 'provider' ? 'Fahrer' : 'Fahrgast');
    diagInfo('Session', s.dTag.slice(-6));
    diagInfo('Eigener Schlüssel', s.ownPubkey.slice(0, 8));
    diagInfo('Status', `${s.status}${s.endReason ? ' (' + s.endReason + ')' : ''}`);
    if (s.status !== 'searching' && s.status !== 'confirming' && s.status !== 'matched') return;
    diagInfo('Standort', s.location ? `${s.location.latitude.toFixed(5)}, ${s.location.longitude.toFixed(5)}` : 'keiner');
    diagInfo('Geohash', `${s.geohash} (Suchstufe ${s.expandLevel})`);
    diagInfo('Kategorie', categoriesOf(s.content).join(',') || 'KEINE');
    diagInfo('Fahrzeug', vehiclesOf(s.content).join(',') || 'KEINE');
    diagInfo('AnyPay', anypayOf(s.content).join(',') || 'KEINE');
    try {
      diagClock(nowSecs());
    } catch {
      diagInfo('Zeit (UTC)', 'nicht geprüft');
    }
  }

  function syncLiveStore() {
    if (!liveState) return;
    diagState(); // DIAG
    const dTag = liveState.dTag;
    const record = {
      ...toLiveRecord(liveState),
      partnerNotInformed: liveOrders.some((o) => o.kind === 'cancel' && o.session === dTag),
    };
    appStore.update((s) => ({ ...s, live: record }));
    refreshLiveNow();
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
    const client = host.getClient();
    stopLiveRuntime();
    // The last claim must not be followed by an older one handed to a relay that connects later.
    client?.forgetReplaceable(dTag, LIVE_KIND);
    liveLastCreatedAt.delete(dTag);
    livePositionCreatedAt.delete(dTag);
    host.forgetSeen(liveSeenIds);
    liveSeenIds.clear();
    void clearStoredLiveSession();
    releaseLiveLock();
  }

  /** Opens, changes and closes the subscriptions so that they fit the state. */
  function syncLiveSubs() {
    const client = host.getClient();
    if (!client || !liveState) return;
    const s = liveState;
    // Nothing is listened for before the own claim is out.
    const looking = (s.status === 'searching' || s.status === 'confirming') && s.expiresAt > 0;
    const partner = s.status === 'matched' ? partnerOf(s)?.pubkey : undefined;
    const peer = watchedPeer(s);
    // Claims and messages older than a minute are of no use any more.
    const recent = () => nowSecs() - LIVE_DM_TTL_SECS;

    const tags = looking ? { t: [counterTagOf(s)], g: searchCells(s), m: matchValuesOf(s.content) } : null;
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
        ? buildFilter({ kinds: [DEFAULT_ENCRYPTED_KIND, POSITION_KIND], authors: [partner], tags: { p: [host.getClient()!.pubkey] }, since: nowSecs() - LIVE_END_TTL_SECS })
        : buildFilter({ kinds: [DEFAULT_ENCRYPTED_KIND], tags: { p: [host.getClient()!.pubkey] }, since: recent() }),
    );
  }

  function syncLiveSub(
    open: { key: string; sub: SubscriptionHandle } | undefined,
    id: string,
    key: string | null,
    filter: () => NostrFilter,
  ): { key: string; sub: SubscriptionHandle } | undefined {
    const client = host.getClient();
    if (open?.key === key) return open;
    if (key === null || !client) {
      open?.sub.close();
      return undefined;
    }
    if (id.startsWith('live-disc')) diagLine(`Sucht: ${JSON.stringify(filter())}`); // DIAG
    if (open) {
      open.sub.update(filter());
      return { key, sub: open.sub };
    }

    const dTag = liveState!.dTag;
    return { key, sub: client.subscribe(id, filter(), (raw, relay) => ingestLive(dTag, [{ raw, relay, source: 'subscription' }])) };
  }

  /** What the relays hand over for the running session goes through the pipeline and into the machine. */
  async function ingestLive(dTag: string, raw: IngestItem[]) {
    const counter = liveState?.dTag === dTag ? counterTagOf(liveState) : null;
    if (!counter) return;
    const seen = (id: string) => liveSeenIds.add(id);

    const results = await ingestRaw(raw, { // DIAG: keeps the results
      live: ({ event, claim }) => {
        seen(event.id);
        // Only a claim of the kind a counterpart publishes.
        if (!event.tags.some((t) => t[0] === 't' && t[1] === counter)) return;
        dispatch(dTag, {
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
        dispatch(dTag, {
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
        if (position.end) dispatch(dTag, { type: 'partnerEnd', sender: event.pubkey, matchId, end: position.end });
        else dispatch(dTag, { type: 'position', sender: event.pubkey, matchId, createdAt: event.created_at, message: position });
      },
    });
    // DIAG: what came in and what the check said.
    (results as any[]).forEach((res, k) => {
      const e = raw[k]?.raw as { kind?: number; pubkey?: string; tags?: string[][] } | undefined;
      const what = e?.kind === LIVE_KIND ? (e.tags?.find((t) => t[0] === 't')?.[1] ?? 'Claim') : e?.kind === POSITION_KIND ? 'Position' : 'Nachricht';
      diagLine(`Eingang ${what} von ${e?.pubkey?.slice(0, 8)}: ${res.status}${res.reason ? ' – ' + res.reason : ''}${res.blacklisted ? ' (ABSENDER GESPERRT)' : ''}`);
    });
    if (liveState?.dTag === dTag && liveState.role === 'provider') diagInfo('Angebot auf dem Schirm', liveState.currentOffer ? 'ja' : 'nein');
  }

  /** Publishes the session's claim. Body and tags are built from the state as it is AFTER the time check. */
  async function publishLiveClaim(dTag: string, purpose: ClaimPurpose, attempt?: number) {
    const client = host.getClient();
    // The driver's search area moves with him: his position is read afresh for a renewal.
    if (purpose === 'heartbeat' && liveState?.dTag === dTag && liveState.role === 'provider') {
      const pos = await devicePosition();
      if (pos && liveState?.dTag === dTag && liveState.status === 'searching') dispatch(dTag, { type: 'moved', ...pos });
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

      diagLine(`Eigene${liveState.role === 'provider' ? 's Angebot' : ' Anfrage'} gesendet: ${published.confirmedBy.length} Relays bestätigt`); // DIAG
      return { ok: published.delivered, expiresAt };
    })();

    if (result) dispatch(dTag, { type: 'claimResult', purpose, ok: result.ok, expiresAt: result.expiresAt, attempt });
  }

  /**
   * The last claim of a session that is going away ("withdrawn"). The session
   * may already be gone when this runs, so nothing is read from it: body and
   * tags come with the action, and the newest `created_at` used so far was
   * taken before the session was removed.
   */
  async function publishLiveFinal(action: Extract<LiveAction, { type: 'publishFinal' }>, lastCreatedAt: number) {
    const client = host.getClient();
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
    const client = host.getClient();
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
    const client = host.getClient();
    if (!client || !liveState || liveState.dTag !== dTag) return;

    const answer = await client.query(
      { kinds: [LIVE_KIND], authors: [pubkey], '#d': [offerId], limit: 1 },
      { timeoutMs: LIVE_OFFER_QUERY_TIMEOUT_MS, retries: 0 },
    );

    await ingestLive(dTag, fromQuery(answer, 'query'));
  }

  /** Sends one entry of the machine's outbox and reports back. */
  async function sendLiveMessage(dTag: string, entry: OutboxEntry) {
    const client = host.getClient();
    if ((await publishTime()) === null || !client) {
      // Without a checked time nothing is sent.
      dispatch(dTag, { type: 'sendResult', id: entry.id, ok: false });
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

    dispatch(dTag, { type: 'sendResult', id: entry.id, ok: sent.delivered });
  }

  // ─── what has to arrive although its session is gone ────────────────

  let liveOrders: StoredLiveOrder[] = [];
  let liveOrdersTimer: ReturnType<typeof setTimeout> | undefined;
  let liveOrdersRunning = false;
  /** Something was added while a run was under way: it goes right after. */
  let liveOrdersAgain = false;

  function addLiveOrder(dTag: string, order: Extract<LiveAction, { type: 'order' }>['order']) {
    const client = host.getClient();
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
    const client = host.getClient();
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
    const client = host.getClient();
    clearTimeout(liveOrdersTimer);
    if (!client || host.isDestroyed()) return;
    if (liveOrdersRunning) {
      liveOrdersAgain = true;
      return;
    }
    liveOrdersRunning = true;
    liveOrdersAgain = false;

    try {
      for (const order of liveOrders.filter((o) => o.from === host.getClient()!.pubkey)) {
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
      if (!host.isDestroyed() && liveOrders.some((o) => o.from === client?.pubkey)) {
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

      const timer = setTimeout(() => resolve(null), LIVE_GPS_GIVE_UP_MS);
      geo.getCurrentPosition(
        (p) => {
          clearTimeout(timer);
          resolve({ lat: p.coords.latitude, lon: p.coords.longitude });
        },
        () => {
          clearTimeout(timer);
          resolve(null);
        },
        { maximumAge: LIVE_GPS_MAX_AGE_MS, timeout: LIVE_GPS_TIMEOUT_MS, enableHighAccuracy: true },
      );
    });
  }

  /** Tells the other side of the match where we are (and the latest quick reply), encrypted. */
  async function publishLivePosition(dTag: string) {
    const client = host.getClient();
    const pos = await devicePosition();
    const now = await requireNow();

    if (!client || !liveState || liveState.dTag !== dTag) return;
    const s = liveState;
    const partner = partnerOf(s);

    if (now === null || !partner || s.status !== 'matched' || !s.share) {
      dispatch(dTag, { type: 'positionResult', ok: false });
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

    dispatch(dTag, { type: 'positionResult', ok: sent.delivered, pillSeq: pill?.seq, ...(pos ? { pos } : {}) });
  }

  let liveRestarting = false;

  /** "Search again" / "Offer again": a plain new session with the inputs of the last one; the position is read afresh. */
  async function liveAgain() {
    const s = liveState;
    if (!s || liveRestarting || (s.status !== 'expired' && s.status !== 'ended')) return;
    liveRestarting = true;

    try {
      const { role, model } = s;
      const content = await withCurrentPosition(s.content);
      if (!content) {
        fail('Your position is not available.');
        return;
      }
      if ((await requireNow()) === null) {
        fail(host.timeUnavailable);
        return;
      }
      if (liveState !== s) return;

      // The menu stays locked across the change from the old session to the new one.
      appStore.update((st) => ({ ...st, submitting: true }));
      dispatch(s.dTag, { type: 'dismiss' });
      void flushLiveOrders();
      await startLiveSession(role, model, content);
    } finally {
      liveRestarting = false;
      host.releaseSubmitLock();
    }
  }

  /** A button of the overlay was tapped. 'abort' and 'finish' arrive here only after "Sure". */
  function tap(button: LiveButton, pillId?: string) {
    if (button === 'again') {
      void liveAgain();
      return;
    }
    if (!liveState) return;
    const input: LiveInput =
      button === 'pill' ? { type: 'userPill', id: pillId! }
      : button === 'accept' ? { type: 'userAccept' }
      : button === 'reject' ? { type: 'userReject' }
      : button === 'cancel' ? { type: 'cancel' }
      : button === 'done' ? { type: 'dismiss' }
      : { type: 'userEnd', kind: button === 'abort' ? 'abort' : 'done' };
    dispatch(liveState.dTag, input);
  }

  /** The page goes away. A running session is not ended: it is stored and picked up again. */
  function destroy() {
    stopLiveRuntime();
    clearTimeout(liveOrdersTimer);
    releaseLiveLock();
    clearInterval(liveClock);
    liveWakeLock.dispose();
  }

  return {
    start,
    restore,
    takeOver: takeOverLive,
    tap,
    flushOrders: flushLiveOrders,
    isBusy: liveBusy,
    /** A ride is open: running, or over and still on screen. */
    isOpen: () => !!liveState,
    destroy,
  };
}
