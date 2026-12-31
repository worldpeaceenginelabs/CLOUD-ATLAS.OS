// The doing half of LIVE: it carries out what the machines (liveMatch.ts) decide.
//
//   relay event → ReceiveVerifyApply ┐
//   tap, timer, GPS ─────────────────┴→ dispatch() → stepLive() → actions → carried out here → Store → overlay, map
//
// It sends, subscribes, stores, keeps the one timer and writes the record the
// overlay shows. It decides nothing about the ride. The rest of the app is
// reached only through `LiveHost`.

import {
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
  claimIdOf,
  acceptOf,
  counterTagOf,
  searchCells,
  watchedPeer,
  vehiclesOf,
  matchValuesOf,
  nextDeadline,
  restoreLive,
  partnerOf,
  type LiveState,
  type LiveInput,
  type LiveAction,
  type LiveStep,
  type ClaimPurpose,
  type DriverState,
  isDriversRide,
} from './liveMatch';
import {
  LIVE_TTL_SECS,
  LIVE_LOOKBACK_SECS,
  LIVE_POSITION_TTL_SECS,
  LIVE_END_TTL_SECS,
  LIVE_HEARTBEAT_RETRY_SECS,
  LIVE_ORDER_RETRY_MS,
  LIVE_TIMER_MIN_MS,
  LIVE_CLOCK_REFRESH_MS,
  LIVE_VIBRATION_MS,
  liveTimings,
} from './liveTimings';
import {
  LIVE_KIND,
  POSITION_KIND,
  type LivePositionMessage,
} from '../orchestrator/SharedValidationRules';
import { get } from 'svelte/store';
import { appStore, setDeleting, showError } from '../orchestrator/appStore';
import { devicePosition } from '../cesium/location';
import { readVehicleDetails } from '../orchestrator/deviceStore';
import { PICKUP_TOO_FAR, pickupAllowed } from './liveRoutePick';
import { getNow, cachedNow } from '../orchestrator/TimeSync';
import {
  type IngestItem,
  type IngestResult,
} from '../orchestrator/ReceiveVerifyApply';
import type { RelaysApi } from '../orchestrator/relays';
import {
  loadLiveSession as loadStoredLiveSession,
  loadLiveOrders,
  saveLive,
  type StoredDeleteOrder,
  type StoredLiveOrder,
  type StoredOrder,
  type StoredRollbackOrder,
} from './liveSessionStore';
import { createLiveWakeLock } from './wakeLock';
import { shell } from '../shared/shell';
import { diagCounterpart, diagLine, diagSearch } from './liveDiag'; // DIAG

/** The hooks the pipeline's results go to. */
export interface IngestHooks {
  live?: (result: Extract<IngestResult, { status: 'live' }>) => void;
  position?: (result: Extract<IngestResult, { status: 'position' }>) => void;
}

/** What LIVE needs from the app around it. */
export interface LiveHost {
  /** Null until the keys are loaded and the client exists. */
  getClient(): NostrClient | null;
  /** The relay list; there whenever the client is. */
  getRelays(): RelaysApi;
  /** Runs relay events through ReceiveVerifyApply. */
  ingestRaw(items: IngestItem[], hooks: IngestHooks): Promise<unknown>;
  /** The pipeline forgets the ids of a session that is over. */
  forgetSeen(ids: Iterable<string>): void;
  /** Blocks a pubkey like a violation would; false without a validated time. */
  block(pubkey: string): Promise<boolean>;
  timeUnavailable: string;
  noRelay: string;
  /** A ride started or stopped running: other background work yields to it. */
  onBusyChange(busy: boolean): void;
}

export type LiveButton = 'accept' | 'reject' | 'cancel' | 'done' | 'abort' | 'finish' | 'again' | 'block' | 'pill';

export type LiveRuntimeApi = ReturnType<typeof createLiveRuntime>;

/**
 * Taps (and the end of the accept's waiting time) take effect at once, also without a validated time: none of these
 * steps looks at it. What they send waits in the outbox for one.
 */
const WITHOUT_TIME: ReadonlySet<LiveInput['type']> = new Set(['dismiss', 'cancel', 'userEnd', 'userAccept', 'userReject', 'userPill', 'partnerBlocked', 'acceptTimeout']);

/** Browser only; must run within the tap that starts a ride. The service worker is what may show notifications. */
function askToNotify() {
  if (typeof Notification === 'undefined' || !('serviceWorker' in navigator)) return;
  void navigator.serviceWorker.register('/sw.js');
  if (Notification.permission === 'default') void Notification.requestPermission();
}

function alertPerson() {
  navigator.vibrate?.(LIVE_VIBRATION_MS);
  const app = shell();
  if (app) {
    app.alert();
    return;
  }
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  // One notification that is replaced each time and sounds again.
  const options = { body: 'LIVE update', icon: '/icons/icon_192.png', tag: 'live', renotify: true };
  void navigator.serviceWorker.ready.then((worker) => worker.showNotification('Cloud Atlas OS', options));
}

export function createLiveRuntime(host: LiveHost) {
  const { ingestRaw } = host;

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
  let releasePosition: (() => void) | null = null;

  /**
   * The position is watched for as long as there is a session on screen, also
   * one that is over ("Search again" needs it): nothing else reads the GPS.
   */
  function syncPositionHold() {
    if (liveState && !releasePosition) releasePosition = devicePosition.retain();
    else if (!liveState && releasePosition) {
      releasePosition();
      releasePosition = null;
    }
  }
  /** The screen stays on while a ride runs (see live/wakeLock.ts). */
  const liveWakeLock = createLiveWakeLock();

  /** Called whenever the ride may have started or ended. */
  function reportBusy() {
    syncPositionHold();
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
    /** The deadline that fired waits for a validated time. */
    ticking?: boolean;
    /** How long a driver's accept may wait to be sent. */
    acceptTimer?: ReturnType<typeof setTimeout>;
    /** The three subscriptions a session can have; which are open follows from its state (syncLiveSubs). */
    discovery?: { key: string; sub: SubscriptionHandle };
    accepts?: { key: string; sub: SubscriptionHandle };
    peer?: { key: string; sub: SubscriptionHandle };
    positions?: { key: string; sub: SubscriptionHandle };
  }

  /** The validated time for "40 s ago" (overlay and map): asked every few seconds. */
  async function refreshLiveNow() {
    if (!liveState) return;
    const liveNow = await getNow();
    if (liveNow !== null) appStore.update((s) => (s.liveNow === liveNow ? s : { ...s, liveNow }));
  }
  const liveClock = setInterval(() => void refreshLiveNow(), LIVE_CLOCK_REFRESH_MS);

  let liveState: LiveState | null = null;
  let liveRuntime: LiveRuntime = {};

  /** The one section a session reads from, picked at random when it begins. */
  let readingSection: number | null = null;
  /** New rides on their way: the relays they connected stay. */
  let starting = 0;

  const reading = () => host.getRelays().ofSection((readingSection ??= host.getRelays().section()));

  /**
   * The relays a ride keeps connected: before the match the section it reads from and the ones that take its claim
   * first, after it the relays of the match. Without a ride none.
   */
  function holdRelays() {
    const client = host.getClient();
    if (!client) return;

    const s = liveState;

    if (!s || !liveBusy()) {
      if (starting) return;
      client.drop('live');
      readingSection = null;
    } else if (s.status === 'matched') {
      client.keep('live', s.matchRelays!);
    } else {
      void host
        .getRelays()
        .firstCarriers(client.pubkey, claimIdOf(s))
        .then((carriers) => {
          if (liveState?.dTag !== s.dTag || !liveBusy() || liveState.status === 'matched') return;
          client.keep('live', [...reading(), ...carriers]);
        });
    }
  }

  /** The new ride that is asked for, kept until it runs: "Offer Again" tries the same once more. */
  let asked: { role: 'requester' | 'provider'; model: string; content: Record<string, any> } | null = null;

  /** What the LiveView says about the new ride. */
  function say(text: string, busy: boolean) {
    const liveStart = { role: asked!.role, text, busy };
    appStore.update((s) => ({ ...s, liveStart, lastError: null }));
  }

  /** The new ride is there, or not wanted any more. */
  function dropStart() {
    asked = null;
    appStore.update((s) => (s.liveStart ? { ...s, liveStart: null } : s));
  }

  function startLiveSession(
    role: 'requester' | 'provider',
    model: string,
    content: Record<string, any>,
  ): boolean {
    const client = host.getClient();
    if (!client) return false;

    const started = initLive({
      role,
      model,
      content,
      ownPubkey: client.pubkey,
      dTag: `live-${role}-${crypto.randomUUID()}`,
    });

    if ('error' in started) {
      say(started.error, false);
      return false;
    }

    stopLiveRuntime();
    diagSearch(role); // DIAG
    apply(started.state.dTag, started);
    return true;
  }

  /**
   * The driver's position is read when a ride starts, not when it was chosen in the
   * menu. A rider's route stays as he confirmed it, as long as he is still within reach of
   * his pickup. `why`: what keeps the ride from starting.
   */
  function withCurrentPosition(content: Record<string, any>): { content: Record<string, any> } | { why: string } {
    const pos = devicePosition.latest();
    if (!pos) {
      const why = get(devicePosition).error ?? 'Your position could not be determined.';
      devicePosition.retry();
      return { why };
    }
    const here = { latitude: pos.lat, longitude: pos.lon };
    if (content.location?.geometry !== 'route') return { content: { ...content, location: { geometry: 'point', point: here } } };
    return pickupAllowed(here, content.location.from) ? { content } : { why: PICKUP_TOO_FAR };
  }

  /**
   * THE ONE WAY to a new ride: from the menu (`over` null), "Offer Again" and "Search Again" (`over`: the ride on
   * screen, which stays as it is while the app is at it). A step that fails says why in the LiveView, and the next tap
   * tries again: nothing starts later by itself. Leaving in the meantime calls it off. False: nothing was started.
   */
  async function newRide(
    role: 'requester' | 'provider',
    model: string,
    content: Record<string, any>,
    over: LiveState | null,
  ): Promise<boolean> {
    askToNotify();
    const ride = { role, model, content };
    asked = ride;
    say('Connecting…', true);
    const wanted = () => !gone && asked === ride;
    const failed = (why: string) => {
      console.warn(`[live] ${why}`);
      if (wanted()) say(why, false);
      return false;
    };

    const client = host.getClient();
    if (!client) return failed(host.noRelay);
    starting++;
    try {
      return await connectRide(client, ride, over, wanted, failed);
    } finally {
      starting--;
      holdRelays();
    }
  }

  /** The steps of a new ride, from the connection on (see newRide). */
  async function connectRide(
    client: NostrClient,
    ride: { role: 'requester' | 'provider'; model: string; content: Record<string, any> },
    over: LiveState | null,
    wanted: () => boolean,
    failed: (why: string) => boolean,
  ): Promise<boolean> {
    const { role, model, content } = ride;
    const urls = reading();
    client.keep('live', urls);
    // Those that are down are tried at once.
    client.reconnectNow();
    const connected = await client.whenConnected(urls, liveTimings.relayWaitSecs * 1000);
    if (!wanted()) return false;
    if (!connected) return failed(host.noRelay);
    if ((await getNow()) === null) return failed(host.timeUnavailable);
    // A stored ride is judged first (with a validated time that takes a moment). If it goes on, nothing new starts.
    await restored;
    if (!wanted()) return false;
    if (liveState?.dTag !== over?.dTag) {
      dropStart();
      return true;
    }

    const current = withCurrentPosition(content);
    if ('why' in current) return failed(current.why);

    if (over) dispatch(over.dTag, { type: 'dismiss' });
    // Nobody who has been blocked is met in a new ride.
    await applyBlocks();
    if (!wanted() || !startLiveSession(role, model, current.content)) return false;
    dropStart();
    // What waits for an earlier ride's partner goes out meanwhile: the new ride does not wait for it.
    void flushLiveOrders();
    return true;
  }

  /** Stops the timers and the subscriptions of the session; the session itself, stored, stays as it is. */
  function stopLiveRuntime() {
    clearTimeout(liveRuntime.timer);
    clearTimeout(liveRuntime.acceptTimer);
    liveRuntime.discovery?.sub.close();
    liveRuntime.accepts?.sub.close();
    liveRuntime.peer?.sub.close();
    liveRuntime.positions?.sub.close();
    liveRuntime = {};
  }

  /** The stored ride has been dealt with. Until then it stays on disk, and no timer runs for the one that is shown. */
  let judged = false;
  /** The page goes away. */
  let gone = false;

  /** Those who wait for a validated time: looked at after every step, so that none waits for a ride that is over. */
  const waiters = new Set<() => void>();
  const lookAtWaiters = () => {
    for (const look of [...waiters]) look();
  };

  /** THE ONE WAIT for a validated time: asked until there is one. Null as soon as it is not wanted any more. */
  function waitForTime(wanted: () => boolean): Promise<number | null> {
    return new Promise((resolve) => {
      let retry: ReturnType<typeof setTimeout> | undefined;
      const done = (now: number | null) => {
        if (!waiters.delete(look)) return;
        clearTimeout(retry);
        resolve(now);
      };
      const look = () => {
        if (gone || !wanted()) done(null);
      };
      const ask = async () => {
        const now = await getNow();
        look();
        if (!waiters.has(look)) return;
        if (now !== null) done(now);
        else retry = setTimeout(() => void ask(), LIVE_HEARTBEAT_RETRY_SECS * 1000);
      };
      waiters.add(look);
      void ask();
    });
  }

  /** The session with this d tag is still the running one. */
  const running = (dTag: string) => liveState?.dTag === dTag && liveBusy();

  /** Resolved once the stored session has been dealt with: a new ride is only started after that. */
  let markRestored: () => void;
  const restored = new Promise<void>((resolve) => (markRestored = resolve));

  /** Resolved once the stored outbox has been read: nothing is put into it from outside before that. */
  let markOrdersLoaded: () => void;
  const ordersLoaded = new Promise<void>((resolve) => (markOrdersLoaded = resolve));

  const isRestored = () => appStore.update((s) => (s.liveRestored ? s : { ...s, liveRestored: true }));

  /**
   * The start of the app, one step after the other: the outbox is loaded, a matched ride is shown at once, then (with a
   * validated time) the blocks are entered, the stored ride is judged, and what waits is sent.
   */
  async function restore() {
    try {
      await restoreLiveSession();
    } finally {
      judged = true;
      isRestored();
      markRestored();
    }
    await releaseInterrupted();
    void flushLiveOrders();
  }

  async function restoreLiveSession() {
    liveOrders = await loadLiveOrders();
    markOrdersLoaded();
    showDeleting();

    const client = host.getClient();
    if (!client) return;

    const stored = await loadStoredLiveSession();
    if (!stored) return;

    if (stored.ownPubkey !== client.pubkey) {
      judged = true;
      persist();
      return;
    }

    // A ride the rider has completed only waits to be closed: shown as it is, nothing to judge, nothing to send.
    if (isDriversRide(stored)) {
      liveState = stored;
      reportBusy();
      syncLiveStore();
      return;
    }

    const shown = stored.status === 'matched';
    if (shown) {
      // A ride that was matched is on screen (and can be ended) without waiting for anything.
      liveState = stored;
      reportBusy();
      syncLiveStore();
      isRestored();
    }

    // Without a validated time nothing can be judged: the session waits. Ended in the meantime: nothing to take up.
    const wanted = () => (shown ? liveState?.dTag === stored.dTag && liveState.status === 'matched' : !liveState);
    const now = await waitForTime(wanted);
    if (now === null) return;

    await applyBlocks();
    if (!wanted()) return;

    judged = true;
    apply(stored.dTag, restoreLive(shown ? liveState! : stored, now));
    syncLiveSubs(now);
    armLiveTimer(now);
  }

  /**
   * THE ONE DOOR to the machine: taps, relay events (already checked by the
   * pipeline), the timer, GPS and the results of sending all come through
   * here. Inputs of a session that is gone or replaced are dropped.
   */
  function dispatch(dTag: string, input: LiveInput, now: number | null = cachedNow()) {
    if (!liveState || liveState.dTag !== dTag) return;
    if (now === null && !WITHOUT_TIME.has(input.type)) {
      void dispatchLater(dTag, input);
      return;
    }
    apply(dTag, stepLive(liveState, input, now));
    if (now !== null) {
      syncLiveSubs(now);
      armLiveTimer(now);
    } else if (liveState && judged) {
      // Deadlines and subscriptions follow with the next validated time.
      clearTimeout(liveRuntime.timer);
      liveRuntime.timer = setTimeout(() => void liveTick(dTag), LIVE_TIMER_MIN_MS);
    }
  }

  /** One step of the machine is taken over: ride and outbox are stored in one write, then what it asks for is done. */
  function apply(dTag: string, step: LiveStep) {
    liveState = step.state;
    for (const action of step.actions) if (action.type === 'order') queueOrder(dTag, action.order);
    // Stored before anything is done: whatever the actions start, a reload finds the state they started from.
    persist();
    reportBusy();
    holdRelays();
    for (const action of step.actions) runLiveAction(dTag, action);
    lookAtWaiters();
  }

  /** A session that is over is not stored (except the driver's completed ride); nor is the stored one touched before it has been judged. */
  function persist(): Promise<void> {
    const keep = !!liveState && (liveBusy() || isDriversRide(liveState));
    return saveLive(liveState ? (keep ? liveState : null) : judged ? null : undefined, liveOrders);
  }

  /** No validated time at hand (the hour is over, or the device slept): what came in waits for one. */
  async function dispatchLater(dTag: string, input: LiveInput) {
    const now = await waitForTime(() => running(dTag));
    if (now !== null) dispatch(dTag, input, now);
  }

  /**
   * A driver's accept goes out as soon as there is a validated time, enough relays and a request that is still alive.
   * After LIVE_ACCEPT_WAIT_SECS it is given up, unless a relay has confirmed it by then.
   */
  async function sendAccept(dTag: string) {
    const claimNo = liveState!.claimNo;
    const waiting = () =>
      liveState?.dTag === dTag && liveState.role === 'provider' && liveState.claimNo === claimNo && liveState.status === 'confirming' && liveState.acceptedAt === undefined;

    clearTimeout(liveRuntime.acceptTimer);
    liveRuntime.acceptTimer = setTimeout(() => dispatch(dTag, { type: 'acceptTimeout', claimNo }), liveTimings.acceptWaitSecs * 1000);

    let now: number | null;
    while ((now = await waitForTime(waiting)) !== null) {
      const relays = host.getRelays().matchRelays();
      if (relays.length > 0 && (liveState as DriverState).currentOffer!.expiresAt > now) {
        dispatch(dTag, { type: 'acceptSend', relays }, now);
        return;
      }
      await new Promise((r) => setTimeout(r, LIVE_HEARTBEAT_RETRY_SECS * 1000));
    }
  }

  /** Wakes the machine at its nearest deadline: one timer, replaced after every step, never stacked. */
  function armLiveTimer(now: number) {
    clearTimeout(liveRuntime.timer);
    liveRuntime.timer = undefined;
    if (!liveState) return;

    const next = nextDeadline(liveState);
    if (next === null) return;

    const dTag = liveState.dTag;
    const delayMs = Math.max(LIVE_TIMER_MIN_MS, (next - now) * 1000);
    liveRuntime.timer = setTimeout(() => void liveTick(dTag), delayMs);
  }

  /** The timer fired: the machine looks at its deadlines, with a validated time. One such wait at a time. */
  async function liveTick(dTag: string) {
    const runtime = liveRuntime;
    if (runtime.ticking) return;
    runtime.ticking = true;
    const now = await waitForTime(() => running(dTag));
    runtime.ticking = false;
    if (now !== null) dispatch(dTag, { type: 'tick' }, now);
  }

  function syncLiveStore() {
    if (!liveState) return;
    const record = toLiveRecord(liveState);
    if (liveState.role === 'provider') record.vehicle = readVehicleDetails(vehiclesOf(liveState.content)[0]);
    appStore.update((s) => ({ ...s, live: record }));
    void refreshLiveNow();
  }

  function runLiveAction(dTag: string, action: LiveAction) {
    switch (action.type) {
      case 'syncStore':
        syncLiveStore();
        return;

      case 'publishClaim':
        void publishLiveClaim(dTag, action.purpose);
        return;

      case 'publishFinal':
        void publishLiveFinal(action, liveLastCreatedAt.get(dTag) ?? 0);
        return;

      case 'order':
        // Already in the outbox (apply), stored with the ride.
        void flushLiveOrders();
        return;

      case 'sendAccept':
        void sendAccept(dTag);
        return;

      case 'sendPosition':
        void publishLivePosition(dTag);
        return;

      case 'vibrate':
        alertPerson();
        return;

      case 'destroy':
        destroyLiveSession(dTag);
        return;

      case 'discard':
        stopLiveRuntime();
        liveState = null;
        // A kept ride leaves the disk with its "Close" or "Offer Again".
        persist();
        holdRelays();
        syncPositionHold();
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
    liveLastCreatedAt.delete(dTag);
    livePositionCreatedAt.delete(dTag);
    host.forgetSeen(liveSeenIds);
    liveSeenIds.clear();
  }

  /** Opens, changes and closes the subscriptions so that they fit the state. */
  function syncLiveSubs(now: number) {
    const client = host.getClient();
    if (!client || !liveState) return;
    const s = liveState;
    // Nothing is listened for before the own claim is out. During a handshake only the partner is listened to.
    const looking = s.status === 'searching' && s.expiresAt > 0;
    const partner = s.status === 'matched' ? partnerOf(s)?.pubkey : undefined;
    const peer = watchedPeer(s);
    // Claims older than a minute are of no use any more.
    const recent = () => now - LIVE_LOOKBACK_SECS;

    const read = reading();
    // From the match on only the relays of the match are used.
    const match = s.matchRelays ?? [];

    const tags = looking ? { t: [counterTagOf(s)], g: searchCells(s), m: matchValuesOf(s.content) } : null;
    liveRuntime.discovery = syncLiveSub(liveRuntime.discovery, `live-disc-${s.dTag}`, tags && JSON.stringify(tags), read, () =>
      buildFilter({ kinds: [LIVE_KIND], tags: tags!, since: recent() }),
    );

    // A driver who searches wider than the rider may accept him from outside the rider's area: asked for by name.
    liveRuntime.accepts = syncLiveSub(liveRuntime.accepts, `live-accept-${s.dTag}`, looking && s.role === 'requester' ? 'me' : null, read, () =>
      buildFilter({ kinds: [LIVE_KIND], tags: { p: [host.getClient()!.pubkey] }, since: recent() }),
    );

    liveRuntime.peer = syncLiveSub(liveRuntime.peer, `live-peer-${s.dTag}`, peer, read, () =>
      buildFilter({ kinds: [LIVE_KIND], authors: [peer!], since: recent() }),
    );

    // From the match on: the partner's positions, nothing else.
    liveRuntime.positions = syncLiveSub(liveRuntime.positions, `live-pos-${s.dTag}`, partner ?? null, match, () =>
      buildFilter({ kinds: [POSITION_KIND], authors: [partner!], tags: { p: [host.getClient()!.pubkey] }, since: now - LIVE_END_TTL_SECS }),
    );
  }

  function syncLiveSub(
    open: { key: string; sub: SubscriptionHandle } | undefined,
    id: string,
    wanted: string | null,
    urls: string[],
    filter: () => NostrFilter,
  ): { key: string; sub: SubscriptionHandle } | undefined {
    const client = host.getClient();
    // The relays belong to the key: a section changes when one of its relays is paused.
    const key = wanted === null ? null : `${wanted} ${urls.join(' ')}`;
    if (open?.key === key) return open;
    if (key === null || !client) {
      open?.sub.close();
      return undefined;
    }
    if (id.startsWith('live-disc')) diagLine(`Searching: ${JSON.stringify(filter())}`); // DIAG
    if (open) {
      open.sub.update(urls, filter());
      return { key, sub: open.sub };
    }

    const dTag = liveState!.dTag;
    return { key, sub: client.subscribe(id, urls, filter(), (raw, relay) => ingestLive(dTag, [{ raw, relay, source: 'subscription' }])) };
  }

  /** What the relays hand over for the running session goes through the pipeline and into the machine. */
  async function ingestLive(dTag: string, raw: IngestItem[]) {
    const counter = liveState?.dTag === dTag ? counterTagOf(liveState) : null;
    if (!counter) return;
    const seen = (id: string) => liveSeenIds.add(id);

    const results = await ingestRaw(raw, { // DIAG: keeps the results
      live: ({ event, claim, accept }) => {
        seen(event.id);
        // Only a claim of the kind a counterpart publishes.
        if (!event.tags.some((t) => t[0] === 't' && t[1] === counter)) return;
        diagCounterpart(liveState!.role, event.pubkey); // DIAG
        dispatch(dTag, {
          type: 'counterpartClaim',
          pubkey: event.pubkey,
          requestId: claim.dTag,
          content: event.content,
          createdAt: event.created_at,
          expiresAt: claim.expiresAt,
          accept,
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
      const what = e?.kind === LIVE_KIND ? (e.tags?.find((t) => t[0] === 't')?.[1] ?? 'Claim') : 'Position';
      diagLine(`Received ${what} from ${e?.pubkey}: ${res.status}${res.reason ? ' – ' + res.reason : ''}${res.blacklisted ? ' (SENDER BLOCKED)' : ''}`);
    });
  }

  /** Publishes the session's claim. Body and tags are built from the state as it is AFTER the time check. */
  async function publishLiveClaim(dTag: string, purpose: ClaimPurpose) {
    const client = host.getClient();
    // The claim this result is about: replaced below by the one the claim is actually built from.
    let claimNo = liveState?.claimNo ?? 0;
    // The driver's search area moves with him: his position is read afresh for a renewal.
    if (purpose === 'heartbeat' && liveState?.dTag === dTag && liveState.role === 'provider') {
      const pos = devicePosition.latest();
      if (pos && liveState?.dTag === dTag && liveState.status === 'searching') dispatch(dTag, { type: 'moved', ...pos });
    }

    const result = await (async (): Promise<{ ok: boolean; expiresAt: number; accept?: boolean } | null> => {
      if (!client) return { ok: false, expiresAt: 0 };

      const now = await getNow();
      if (now === null) return { ok: false, expiresAt: 0 };
      // Nothing is sent from a session that is over.
      if (!liveState || liveState.dTag !== dTag || !liveBusy()) return null;

      const createdAt = Math.max(now, (liveLastCreatedAt.get(dTag) ?? 0) + 1);
      const expiresAt = claimExpiry(liveState, createdAt);
      if (expiresAt === null) return null;
      liveLastCreatedAt.set(dTag, createdAt);
      claimNo = liveState.claimNo;

      const accept = acceptOf(liveState);

      // Delivered = every section has said OK. Otherwise the claim is not out there.
      const role = liveState.role;
      const claim = client.signReplaceable({
        dTag: claimIdOf(liveState),
        kind: LIVE_KIND,
        tags: claimTags(liveState, expiresAt),
        content: claimBody(liveState, accept ? client.encrypt(accept.to, JSON.stringify(accept.body)) : undefined),
        createdAt,
      });
      const delivered = (await host.getRelays().publish(claim)) !== null;

      diagLine(`Own ${role === 'provider' ? 'offer' : 'request'} sent: ${delivered ? 'confirmed' : 'NOT confirmed'}`); // DIAG
      return { ok: delivered, expiresAt, accept: delivered && !!accept };
    })();

    if (result) dispatch(dTag, { type: 'claimResult', purpose, claimNo, ...result });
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

    const now = await getNow();
    if (now === null) return;

    const createdAt = Math.max(now, lastCreatedAt + 1);
    await host.getRelays().publish(
      client.signReplaceable({
        dTag: action.claimId,
        kind: LIVE_KIND,
        tags: [...action.tags, ['expiration', String(createdAt + LIVE_TTL_SECS)]],
        content: action.body,
        createdAt,
      }),
    );
  }

  // ─── the outbox: what has to happen although what asked for it is gone ───

  let liveOrders: StoredOrder[] = [];
  let liveOrdersTimer: ReturnType<typeof setTimeout> | undefined;
  let liveOrdersRunning = false;
  /** Something was added while a run was under way: it goes right after. */
  let liveOrdersAgain = false;

  /** Into the outbox; written to disk by the step it belongs to (persist). */
  function queueOrder(dTag: string, order: Extract<LiveAction, { type: 'order' }>['order']) {
    const client = host.getClient();
    if (!client) return;
    const entry: StoredLiveOrder = {
      ...order,
      id: `${order.kind}:${order.requestId}:${order.to}`,
      from: client.pubkey,
      since: cachedNow(),
      // Newer than the position it replaces, or the relays would keep the position.
      notBefore: (livePositionCreatedAt.get(dTag) ?? 0) + 1,
    };
    liveOrders = [...liveOrders.filter((o) => o.id !== entry.id), entry];
  }

  /** The end of a match as a position event: it replaces the sender's last position. */
  async function sendEndEvent(order: StoredLiveOrder, end: NonNullable<LivePositionMessage['end']>, createdAt: number): Promise<boolean> {
    const client = host.getClient();
    if (!client) return false;
    const event = client.signEncrypted(
      order.to,
      JSON.stringify({ pos: null, end }),
      createdAt,
      [['d', `pos-${order.requestId}`], ['expiration', String(createdAt + LIVE_END_TTL_SECS)]],
      POSITION_KIND,
    );
    return host.getRelays().send(order.relays, event);
  }

  // ─── own listings and missions: deletions and rollbacks ───

  /** One order per entry and key: a deletion after an import of another key does not replace the one of the old key. */
  function entryOrderId(kind: 'delete' | 'rollback', event: NostrEvent): string {
    return `${kind}:${event.kind}:${event.pubkey}:${event.tags.find((t) => t[0] === 'd')?.[1]}`;
  }

  const dTagOf = (order: StoredDeleteOrder | StoredRollbackOrder) => order.event.tags.find((t) => t[0] === 'd')?.[1] ?? '';

  /** The deletions not every section has confirmed yet. */
  const openDeletes = () => ownOrders().filter((o): o is StoredDeleteOrder => o.kind === 'delete' && !o.done);

  /** What "Deleting…" is shown for. */
  function showDeleting() {
    setDeleting(openDeletes().map((o) => `${o.from}:${dTagOf(o)}`));
  }

  /** The `d` tags of this kind that a deletion or a rollback still has business with. */
  function pendingSlots(kind: number): string[] {
    return ownOrders()
      .filter((o): o is StoredDeleteOrder | StoredRollbackOrder => o.kind === 'rollback' || (o.kind === 'delete' && !o.done))
      .filter((o) => o.event.kind === kind)
      .map(dTagOf);
  }

  /** Whether a deletion of this entry is still waiting for its confirmations: until then the entry stays. */
  function isDeleting(kind: number, author: string, dTag: string): boolean {
    return openDeletes().some((o) => o.event.kind === kind && o.from === author && dTagOf(o) === dTag);
  }

  /** Whether this is the marker of a deletion that is still waiting: it takes no effect here yet. */
  const isPendingMarker = (eventId: string) => openDeletes().some((o) => o.event.id === eventId);

  function putOrder(order: StoredOrder): Promise<void> {
    liveOrders = [...liveOrders.filter((o) => o.id !== order.id), order];
    showDeleting();
    return persist();
  }

  /** Deliveries under way: one at a time per order. */
  const delivering = new Set<string>();

  /**
   * One attempt at a deletion: every section until all have confirmed it, then the entry goes, and after that the
   * relays that had confirmed the entry. False if no relay took it.
   */
  async function deliverDelete(order: StoredDeleteOrder): Promise<boolean> {
    delivering.add(order.id);
    let taken = false;
    const confirmed = (url: string) => {
      taken = true;
      order.also = order.also.filter((u) => u !== url);
    };

    try {
      if (!order.done && (await host.getRelays().publish(order.event, confirmed)) !== null) {
        order.done = true;
        diagLine(`Deletion confirmed by every section: ${dTagOf(order)}`); // DIAG
        showDeleting();
        await ingestRaw([{ raw: order.event, source: 'echo' }], {});
      }
      if (order.done && order.also.length) await host.getRelays().send(order.also, order.event, confirmed);
      // A newer order for the same entry has taken over meanwhile: it is not touched.
      if (liveOrders.includes(order)) await (order.done && !order.also.length ? dropOrder(order) : persist());
    } finally {
      delivering.delete(order.id);
    }

    return taken;
  }

  /**
   * A listing or mission of the person's own is deleted. `also`: the relays known to hold it. False: no relay could
   * be reached, and nothing changes.
   */
  async function queueDelete(event: NostrEvent, also: string[]): Promise<boolean> {
    await ordersLoaded;
    const client = host.getClient();
    if (!client) return false;

    const id = entryOrderId('delete', event);
    const before = liveOrders.find((o): o is StoredDeleteOrder => o.id === id && o.kind === 'delete');
    const order: StoredDeleteOrder = {
      kind: 'delete', id, from: client.pubkey, event, done: false, also: [...new Set([...(before?.also ?? []), ...also])],
    };
    delivering.add(id);
    await putOrder(order);

    const taken = await deliverDelete(order);
    if (!taken && !order.done) await dropOrder(order);
    else void flushLiveOrders();
    return taken || order.done;
  }

  /** Into the outbox before the publish it undoes, and on disk before anything is sent. */
  async function holdRollback(event: NostrEvent, title: string): Promise<void> {
    await ordersLoaded;
    const client = host.getClient();
    if (!client) return;
    await putOrder({ kind: 'rollback', id: entryOrderId('rollback', event), from: client.pubkey, event, held: true, title });
  }

  /** The publish succeeded: there is nothing to undo. */
  async function dropRollback(event: NostrEvent): Promise<void> {
    const order = liveOrders.find((o) => o.kind === 'rollback' && o.event.id === event.id);
    if (order) await dropOrder(order);
  }

  /** The publish failed: undone, here at once and at the relays. */
  async function releaseRollback(event: NostrEvent): Promise<void> {
    const order = liveOrders.find((o): o is StoredRollbackOrder => o.kind === 'rollback' && o.event.id === event.id);
    if (!order) return;
    order.held = false;
    diagLine(`Undoing the publish of “${order.title}”`); // DIAG
    await persist();
    await ingestRaw([{ raw: order.event, source: 'echo' }], {});
    void flushLiveOrders();
  }

  /** A rollback still held at the start: the app went away during the publish. */
  async function releaseInterrupted(): Promise<void> {
    for (const order of ownOrders()) {
      if (order.kind !== 'rollback' || !order.held) continue;
      showError(`Publishing of “${order.title}” was interrupted, so it’s being undone. Please publish again.`);
      await releaseRollback(order.event);
    }
  }

  function dropOrder(order: StoredOrder): Promise<void> {
    liveOrders = liveOrders.filter((o) => o !== order);
    showDeleting();
    return persist();
  }

  /** The orders given with the key that is in use. */
  const ownOrders = () => liveOrders.filter((o) => o.from === host.getClient()?.pubkey);

  /** The blocks that wait are entered (that needs a validated time, no relays). */
  async function applyBlocks() {
    for (const order of ownOrders()) {
      if (order.kind === 'block' && (await host.block(order.to))) dropOrder(order);
    }
  }

  /**
   * Works through the outbox: blocks first, then the rest; each stays until it is confirmed (a ride's message by a
   * relay of the match, a deletion or rollback by every section). A ride's message is built and signed now, with the
   * validated time of now; a marker is signed already and given up once it has run out.
   */
  async function flushLiveOrders() {
    const client = host.getClient();
    clearTimeout(liveOrdersTimer);
    if (!client || gone) return;
    if (liveOrdersRunning) {
      liveOrdersAgain = true;
      return;
    }
    liveOrdersRunning = true;
    liveOrdersAgain = false;

    try {
      await applyBlocks();
      for (const order of ownOrders()) {
        if (order.kind === 'block' || delivering.has(order.id) || (order.kind === 'rollback' && order.held)) continue;
        const now = await getNow();
        if (now === null) break;

        if (order.kind !== 'delete' && order.kind !== 'rollback') {
          if (await sendEndEvent(order, order.kind, Math.max(now, order.notBefore))) await dropOrder(order);
        } else if (Number(order.event.tags.find((t) => t[0] === 'expiration')?.[1]) <= now) {
          await dropOrder(order);
        } else if (order.kind === 'delete') {
          await deliverDelete(order);
        } else if ((await host.getRelays().publish(order.event)) !== null) {
          await dropOrder(order);
        }
      }
    } finally {
      liveOrdersRunning = false;
      // A held rollback waits for its publish, not for the timer.
      if (!gone && ownOrders().some((o) => o.kind !== 'rollback' || !o.held)) {
        liveOrdersTimer = setTimeout(() => void flushLiveOrders(), liveOrdersAgain ? 0 : LIVE_ORDER_RETRY_MS);
      }
    }
  }

  /** `created_at` of the last position event per match: every one is newer than the one before, or the relays would keep the old one. */
  const livePositionCreatedAt = new Map<string, number>();

  /** Tells the other side of the match where we are (and the latest quick reply), encrypted. */
  async function publishLivePosition(dTag: string) {
    const client = host.getClient();
    const now = await waitForTime(() => liveState?.dTag === dTag && liveState.status === 'matched');

    if (now === null || !client || !liveState) return;
    const pos = devicePosition.latest();
    const s = liveState;
    const partner = partnerOf(s);

    if (!partner || !s.share) {
      dispatch(dTag, { type: 'positionResult', ok: false });
      return;
    }

    const createdAt = Math.max(now, (livePositionCreatedAt.get(dTag) ?? 0) + 1);
    livePositionCreatedAt.set(dTag, createdAt);

    const pill = s.share.pill;
    // The driver's vehicle goes with every position (the event is replaceable); a rider has none.
    const vehicle = s.role === 'provider' ? readVehicleDetails(vehiclesOf(s.content)[0]) : null;
    const body = JSON.stringify({
      pos,
      ...(vehicle ? { vehicle } : {}),
      ...(pill ? { pill: { id: pill.id, seq: pill.seq } } : {}),
      ...(s.share.seenPillSeq > 0 ? { ack: s.share.seenPillSeq } : {}),
    });

    const event = client.signEncrypted(
      partner.pubkey,
      body,
      createdAt,
      [['d', `pos-${partner.requestId}`], ['expiration', String(createdAt + LIVE_POSITION_TTL_SECS)]],
      POSITION_KIND,
    );
    const ok = await host.getRelays().send(s.matchRelays!, event);

    dispatch(dTag, { type: 'positionResult', ok, pillSeq: pill?.seq, ...(pos ? { pos } : {}) });
  }

  /** "Search Again": the ride that is over (if any) goes, and the rider confirms his pickup and route again. */
  function repickRide(over: LiveState | null) {
    if (over) dispatch(over.dTag, { type: 'dismiss' });
    dropStart();
    appStore.update((a) => ({ ...a, repick: true }));
  }

  /**
   * One button for all the ways a ride ends without a match or after one. Rider ("Search Again"): the route dialog
   * opens, and he submits as always. Driver ("Offer Again"): a plain new session with the inputs of the ride on
   * screen, or of the one that did not start, from the position as it is now.
   */
  function again() {
    // One that is on its way is not asked for twice.
    if (get(appStore).liveStart?.busy) return;
    const s = liveState;
    if (s && s.status !== 'expired' && s.status !== 'ended') return;
    const ride = s ?? asked;
    if (!ride) return;
    if (ride.role === 'requester') repickRide(s);
    else void newRide(ride.role, ride.model, ride.content, s);
  }

  /** The partner of the ride that is over is blocked, on this device only: shown at once, entered through the outbox. */
  function blockPartner() {
    const s = liveState;
    const partner = s && partnerOf(s);
    if (!s || !partner) return;
    // Into the outbox first: the step that follows stores both.
    queueOrder(s.dTag, { kind: 'block', to: partner.pubkey, requestId: partner.requestId, relays: [] });
    dispatch(s.dTag, { type: 'partnerBlocked' });
    void flushLiveOrders();
  }

  /** A button of the overlay was tapped. 'abort', 'finish' and 'block' arrive here only after "Sure". */
  function tap(button: LiveButton, pillId?: string) {
    if (button === 'again') {
      again();
      return;
    }
    if (button === 'block') {
      blockPartner();
      return;
    }
    // Leaving calls off a new ride that is still on its way.
    if (button === 'cancel' || button === 'done') dropStart();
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
    gone = true;
    lookAtWaiters();
    stopLiveRuntime();
    clearTimeout(liveOrdersTimer);
    clearInterval(liveClock);
    liveWakeLock.dispose();
  }

  return {
    /** A new ride from the menu. */
    start: (role: 'requester' | 'provider', model: string, content: Record<string, any>) => newRide(role, model, content, null),
    restore,
    tap,
    queueDelete,
    holdRollback,
    dropRollback,
    releaseRollback,
    pendingSlots,
    isDeleting,
    isPendingMarker,
    isBusy: liveBusy,
    /** A ride is open: asked for, running, or over and still on screen. */
    isOpen: () => !!liveState || !!get(appStore).liveStart,
    destroy,
  };
}
