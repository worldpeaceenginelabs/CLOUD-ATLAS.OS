// The rider's side of LIVE matching: a pure machine.
//
// stepRider(state, input, now) → { state, actions }
//
// A rider publishes a request and waits. A driver's accept message starts a
// handshake (see liveCore.ts); the rider's own `matched` claim is its last
// step. Nothing in here knows a timer, a relay or the clock: the Orchestrator
// feeds in what happens (and the current time) and carries out the actions.

import {
  LIVE_ACCEPT_QUEUE_MAX,
  LIVE_HANDLED_MAX,
  finalClaim,
  liveTimings,
  none,
  noteSighting,
  onMatchEnd,
  queueMessage,
  resumeSearch,
  startSharing,
  stepShared,
  type AcceptEntry,
  type LiveAction,
  type LiveHooks,
  type LiveInput,
  type LiveNoticeCode,
  type LiveStep,
  type RiderState,
} from './liveCore';

// ─── accepts: one at a time ────────────────────────────────────────────

/**
 * Takes the next accept from the queue, if the rider is free for one. The
 * sender must have a current offer with the id he names: the rider knows it
 * from a claim he has seen, or asks the relays for it and waits a short while.
 */
function proceedQueue(state: RiderState, now: number): LiveStep {
  if (state.status !== 'searching') return { state, actions: [] };

  let s = state;
  const actions: LiveAction[] = [];

  for (;;) {
    const [entry, ...rest] = s.acceptQueue;
    if (!entry) return { state: s, actions };

    if (entry.expiresAt <= now) {
      s = { ...s, acceptQueue: rest };
      continue;
    }

    // An offer we saw but whose last sighting has run out may have been renewed since: it is asked for again.
    const seen = s.offers[entry.sender];
    const offer = seen && seen.expiresAt > now ? seen : undefined;

    if (offer) {
      const valid = offer.offerId === entry.offerId && offer.status === 'searching';
      if (!valid) {
        s = { ...s, acceptQueue: rest };
        continue;
      }
      return startAttempt(s, entry, rest, now, actions);
    }

    // The offer is not known (yet).
    if (entry.checkUntil !== undefined) {
      if (entry.checkUntil <= now) {
        s = { ...s, acceptQueue: rest };
        continue;
      }
      return { state: s, actions };
    }

    s = { ...s, acceptQueue: [{ ...entry, checkUntil: now + liveTimings.offerCheckSecs }, ...rest] };
    actions.push({ type: 'fetchOffer', pubkey: entry.sender, offerId: entry.offerId });
    return { state: s, actions };
  }
}

function startAttempt(state: RiderState, entry: AcceptEntry, rest: AcceptEntry[], now: number, before: LiveAction[]): LiveStep {
  const n = state.attemptSeq + 1;
  return {
    state: {
      ...state,
      status: 'confirming',
      peerPubkey: entry.sender,
      attempt: { n, driver: entry.sender, offerId: entry.offerId, since: entry.createdAt },
      attemptSeq: n,
      acceptQueue: rest,
      notice: null,
      deadlines: { attemptAt: now + liveTimings.attemptSecs },
    },
    actions: [...before, { type: 'syncStore' }, { type: 'publishClaim', purpose: 'match', attempt: n }],
  };
}

/**
 * The handshake did not work out: back to searching. `tellDriver`: the driver
 * does not know yet and gets a neutral abort. `fromMatch`: the rider had
 * shown the match already, so the workflow and the search start again.
 */
function failAttempt(
  state: RiderState,
  now: number,
  options: { tellDriver: boolean; notice: LiveNoticeCode; fromMatch?: boolean },
): LiveStep {
  const attempt = state.attempt;
  let s: RiderState = { ...state, status: 'searching', peerPubkey: undefined, attempt: null, notice: options.notice, deadlines: {} };
  s = resumeSearch(s, now) as RiderState;

  const actions: LiveAction[] = [{ type: 'syncStore' }];
  if (options.fromMatch) actions.push({ type: 'startDiscovery' });

  if (options.tellDriver && attempt) {
    const queued = queueMessage(s, { type: 'abort', to: attempt.driver, requestId: s.dTag, offerId: attempt.offerId, kind: 'technical' }, now);
    s = queued.state as RiderState;
    actions.push(queued.action);
  }

  // The next driver in line gets his turn at once; his attempt publishes the claim, so the "searching" claim is not needed.
  const next = proceedQueue(s, now);
  if (next.state.status === 'confirming') return { state: next.state, actions: [...actions, ...next.actions] };

  return { state: next.state, actions: [...actions, { type: 'publishClaim', purpose: 'revert' }, ...next.actions] };
}

// ─── inputs ────────────────────────────────────────────────────────────

function onCounterpartClaim(state: RiderState, input: Extract<LiveInput, { type: 'counterpartClaim' }>, now: number): LiveStep {
  if (state.status !== 'searching' && state.status !== 'confirming') return none(state);

  let body: any;
  try {
    body = JSON.parse(input.content);
  } catch {
    return none(state);
  }

  let s = noteSighting(state, input.pubkey, now) as RiderState;

  // What the rider knows about a driver's offer: the basis for judging his accept.
  if (input.requestId) {
    const status = typeof body?.status === 'string' ? body.status : 'searching';
    s = { ...s, offers: { ...s.offers, [input.pubkey]: { offerId: input.requestId, expiresAt: input.expiresAt, status } } };
  }

  return proceedQueue(s, now);
}

function onAccept(state: RiderState, input: Extract<LiveInput, { type: 'dm' }>, now: number): LiveStep {
  const m = input.message;

  if (state.status !== 'searching' && state.status !== 'confirming') return none(state);
  if (m.requestId !== state.dTag || m.offerId === undefined) return none(state);
  if (state.handled.includes(input.eventId)) return none(state);

  const entry: AcceptEntry = { sender: input.sender, offerId: m.offerId, eventId: input.eventId, createdAt: input.createdAt, expiresAt: input.expiresAt };
  const queue = [...state.acceptQueue.filter((e) => e.sender !== input.sender), entry].slice(-LIVE_ACCEPT_QUEUE_MAX);
  const s: RiderState = { ...state, acceptQueue: queue, handled: [...state.handled, input.eventId].slice(-LIVE_HANDLED_MAX) };

  return proceedQueue(s, now);
}

function onAbort(state: RiderState, input: Extract<LiveInput, { type: 'dm' }>, now: number): LiveStep {
  const m = input.message;
  const a = state.attempt;

  // Only an abort about the handshake that is running (or has just been shown as a match) counts.
  if (!a || input.sender !== a.driver || m.offerId !== a.offerId || m.requestId !== state.dTag) return none(state);
  // An abort created before this attempt's accept was said about an earlier attempt (it may be handed over late).
  if (input.createdAt < a.since) return none(state);

  if (state.status === 'confirming') {
    return failAttempt(state, now, { tellDriver: false, notice: m.kind === 'person' ? 'driver_withdrew' : 'handshake_failed' });
  }

  if (state.status === 'matched') {
    // The driver says the match never stood on his side.
    if (m.kind === 'technical') return failAttempt(state, now, { tellDriver: false, notice: 'handshake_failed', fromMatch: true });
    // A person withdrew right when the match came about.
    return onMatchEnd(state, input);
  }

  return none(state);
}

function onMatchResult(state: RiderState, input: Extract<LiveInput, { type: 'claimResult' }>, now: number): LiveStep {
  // The result of an older attempt, or of one that is over, is of no interest.
  if (state.status !== 'confirming' || input.attempt !== state.attempt?.n) return none(state);

  if (!input.ok) {
    // Not enough relays confirmed: try again shortly, as long as the attempt lasts.
    return { state: { ...state, deadlines: { ...state.deadlines, matchRetryAt: now + liveTimings.matchRetrySecs } }, actions: [] };
  }

  return {
    state: startSharing({ ...state, status: 'matched', expiresAt: input.expiresAt, acceptQueue: [], notice: null, deadlines: {} }, now),
    // The driver's offers are of no interest any more; messages still are.
    actions: [{ type: 'closeDiscovery' }, { type: 'syncStore' }],
  };
}

function onCancel(state: RiderState): LiveStep {
  const actions: LiveAction[] = [{ type: 'closeSubs' }, finalClaim(state)];

  // A driver who is being confirmed is told that a person withdrew.
  if (state.status === 'confirming' && state.attempt) {
    actions.push({ type: 'sendFinal', to: state.attempt.driver, requestId: state.dTag, offerId: state.attempt.offerId, kind: 'person' });
  }

  actions.push({ type: 'discard' });
  return { state: { ...state, status: 'cancelled', deadlines: {}, acceptQueue: [] }, actions };
}

const hooks: LiveHooks = {
  // A rider's abort that could not be delivered is not tried further: the driver gives up on his own.
  gaveUp: (state) => none(state),

  tick(state, now) {
    if (state.role !== 'requester') return none(state);
    let s: RiderState = state;
    const actions: LiveAction[] = [];

    // Offers that have run out are forgotten.
    if (Object.values(s.offers).some((o) => o.expiresAt <= now)) {
      s = { ...s, offers: Object.fromEntries(Object.entries(s.offers).filter(([, o]) => o.expiresAt > now)) };
    }

    if (s.status === 'confirming') {
      const d = s.deadlines;

      if (d.attemptAt !== undefined && d.attemptAt <= now) {
        return failAttempt(s, now, { tellDriver: true, notice: 'handshake_failed' });
      }

      if (d.matchRetryAt !== undefined && d.matchRetryAt <= now) {
        s = { ...s, deadlines: { ...s.deadlines, matchRetryAt: undefined } };
        actions.push({ type: 'publishClaim', purpose: 'match', attempt: s.attempt?.n });
      }
    }

    // Accepts that ran out of time, an offer that never turned up: the next one gets its turn.
    const queue = proceedQueue(s, now);
    return { state: queue.state, actions: [...actions, ...queue.actions] };
  },
};

export function stepRider(state: RiderState, input: LiveInput, now: number): LiveStep {
  switch (input.type) {
    case 'claimResult':
      return input.purpose === 'match' ? onMatchResult(state, input, now) : stepShared(state, input, now, hooks);

    case 'counterpartClaim':
      return onCounterpartClaim(state, input, now);

    case 'dm':
      if (input.message.type === 'accept') return onAccept(state, input, now);
      if (input.message.type === 'aborted' || input.message.type === 'done') return onMatchEnd(state, input);
      if (input.message.type === 'abort') return onAbort(state, input, now);
      return none(state);

    case 'cancel':
      return onCancel(state);

    // Decisions on offers belong to the driver.
    case 'userAccept':
    case 'userReject':
      return none(state);

    default:
      return stepShared(state, input, now, hooks);
  }
}
