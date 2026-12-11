// The rider's side of LIVE matching: a pure machine.
//
// stepRider(state, input, now) → { state, actions }
//
// A rider publishes a request and waits. The first driver's accept he can
// verify starts the handshake (see liveCore.ts); every other accept is
// rejected. Nothing in here knows a timer, a relay or the clock: the
// liveRuntime.ts feeds in what happens (and the current time) and carries out
// the actions.

import {
  LIVE_HANDLED_MAX,
  LIVE_MATCH_RETRY_SECS,
  LIVE_PENDING_MAX,
  backToSearching,
  endSession,
  fits,
  liveTimings,
  none,
  noteSighting,
  queueMessage,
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

// ─── accepts: the first one that holds ─────────────────────────────────

/** Tells a driver that his accept is not taken. */
function reject(state: RiderState, entry: AcceptEntry, now: number): { state: RiderState; actions: LiveAction[] } {
  const queued = queueMessage(state, { type: 'abort', to: entry.sender, requestId: state.dTag, offerId: entry.offerId, kind: 'technical' }, now);
  return { state: queued.state as RiderState, actions: [queued.action] };
}

/**
 * Looks at the accepts whose offer is being verified. The sender must have a
 * current offer with the id he names: the rider knows it from a claim he has
 * seen, or asks the relays for it and waits a short while.
 */
function checkPending(state: RiderState, now: number): LiveStep {
  if (state.status !== 'searching') return { state, actions: [] };

  let s = state;
  const actions: LiveAction[] = [];

  for (const entry of state.pending) {
    const without = s.pending.filter((e) => e !== entry && e.eventId !== entry.eventId);

    if (entry.expiresAt <= now) {
      s = { ...s, pending: without };
      continue;
    }

    // An offer we saw but whose last sighting has run out may have been renewed since: it is asked for again.
    const seen = s.offers[entry.sender];
    const offer = seen && seen.expiresAt > now ? seen : undefined;

    if (offer) {
      if (offer.offerId === entry.offerId && offer.status === 'searching') {
        return startAttempt({ ...s, pending: without }, entry, now, actions);
      }
      const turnedDown = reject({ ...s, pending: without }, entry, now);
      s = turnedDown.state;
      actions.push(...turnedDown.actions);
    } else if (entry.checkUntil === undefined) {
      const checking = { ...entry, checkUntil: now + liveTimings.offerCheckSecs };
      s = { ...s, pending: s.pending.map((e) => (e.eventId === entry.eventId ? checking : e)) };
      actions.push({ type: 'fetchOffer', pubkey: entry.sender, offerId: entry.offerId });
    } else if (entry.checkUntil <= now) {
      // Nothing to be seen of this sender: he gets no answer.
      s = { ...s, pending: without };
    }
  }

  return { state: s, actions };
}

function startAttempt(state: RiderState, entry: AcceptEntry, now: number, before: LiveAction[]): LiveStep {
  const n = state.attemptSeq + 1;
  const until = entry.createdAt + liveTimings.handshakeSecs;
  const actions = [...before];

  // No waiting line: everybody else is told at once.
  let s: RiderState = state;
  for (const other of state.pending) {
    if (other.sender === entry.sender) continue;
    const turnedDown = reject(s, other, now);
    s = turnedDown.state;
    actions.push(...turnedDown.actions);
  }

  return {
    state: {
      ...s,
      status: 'confirming',
      peerPubkey: entry.sender,
      attempt: { n, driver: entry.sender, offerId: entry.offerId, since: entry.createdAt, code: entry.code },
      attemptSeq: n,
      pending: [],
      notice: null,
      handshakeUntil: until,
      deadlines: { attemptAt: until },
    },
    actions: [...actions, { type: 'syncStore' }, { type: 'publishClaim', purpose: 'match', attempt: n }],
  };
}

/**
 * The handshake did not work out: back to searching. `tellDriver`: the driver
 * does not know yet. The rider has published `matched`, so he may believe in
 * the match: it is kept and sent until it has arrived.
 */
function failAttempt(state: RiderState, now: number, options: { tellDriver: boolean; notice: LiveNoticeCode }): LiveStep {
  const attempt = state.attempt;
  const back = backToSearching(state, options.notice, now);
  if (!options.tellDriver || !attempt) return back;

  const order: LiveAction = {
    type: 'order',
    order: { kind: 'failed', to: attempt.driver, requestId: state.dTag, offerId: attempt.offerId, abortKind: 'technical' },
  };
  return { state: back.state, actions: [order, ...back.actions] };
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

  const status = typeof body?.status === 'string' ? body.status : 'searching';
  const a = state.attempt;

  // The handshake's last step: the driver's own `matched`, naming this request.
  if (state.status === 'confirming' && a && input.pubkey === a.driver) {
    if (input.requestId !== a.offerId || input.createdAt < a.since) return none(state);

    if (status === 'matched') {
      const until = state.handshakeUntil ?? 0;
      if (body.winnerPubkey !== state.ownPubkey || body.winnerRequestId !== state.dTag) {
        return failAttempt(state, now, { tellDriver: false, notice: 'handshake_failed' });
      }
      if (input.createdAt > until || now > until) return none(state);
      return {
        state: startSharing({ ...state, status: 'matched', offers: {}, pending: [], handled: [], notice: null, deadlines: {} }, now),
        actions: [{ type: 'syncStore' }],
      };
    }
    if (status === 'cancelled') return failAttempt(state, now, { tellDriver: false, notice: 'driver_withdrew' });
  }

  // Only what fits is of interest, whatever a relay hands over.
  if (status === 'searching' && !fits(state.content, body)) return none(state);

  let s = noteSighting(state, input.pubkey, now) as RiderState;

  // What the rider knows about a driver's offer: the basis for judging his accept.
  if (input.requestId) {
    s = { ...s, offers: { ...s.offers, [input.pubkey]: { offerId: input.requestId, expiresAt: input.expiresAt, status } } };
  }

  return checkPending(s, now);
}

function onAccept(state: RiderState, input: Extract<LiveInput, { type: 'dm' }>, now: number): LiveStep {
  const m = input.message;

  if (state.status !== 'searching' && state.status !== 'confirming') return none(state);
  if (m.requestId !== state.dTag || m.offerId === undefined || m.code === undefined) return none(state);
  if (state.handled.includes(input.eventId)) return none(state);
  // Too late for the handshake window.
  if (now >= input.createdAt + liveTimings.handshakeSecs) return none(state);

  const entry = { sender: input.sender, offerId: m.offerId, eventId: input.eventId, createdAt: input.createdAt, expiresAt: input.expiresAt, code: m.code };
  const s: RiderState = { ...state, handled: [...state.handled, input.eventId].slice(-LIVE_HANDLED_MAX) };

  if (s.status === 'confirming') {
    return s.attempt?.driver === input.sender ? { state: s, actions: [] } : reject(s, entry, now);
  }

  const pending = [...s.pending.filter((e) => e.sender !== input.sender), entry].slice(-LIVE_PENDING_MAX);
  return checkPending({ ...s, pending }, now);
}

/** A driver's rejection or withdrawal. */
function onAbort(state: RiderState, input: Extract<LiveInput, { type: 'dm' }>, now: number): LiveStep {
  const m = input.message;
  const a = state.attempt;
  if (m.requestId !== state.dTag) return none(state);

  // Before a handshake: whatever this driver had accepted is off.
  if (!a) return { state: { ...state, pending: state.pending.filter((e) => e.sender !== input.sender) }, actions: [] };

  if (input.sender !== a.driver || m.offerId !== a.offerId) return none(state);
  // Created before this attempt's accept: said about an earlier attempt (it may be handed over late).
  if (input.createdAt < a.since) return none(state);

  const notice: LiveNoticeCode = m.kind === 'person' ? 'driver_withdrew' : 'handshake_failed';
  if (state.status === 'confirming') return failAttempt(state, now, { tellDriver: false, notice });

  if (state.status === 'matched') {
    // The driver says the match never stood on his side.
    if (m.kind === 'technical') return failAttempt(state, now, { tellDriver: false, notice });
    // A person withdrew right when the match came about.
    return endSession(state, 'ended', 'partner_aborted');
  }

  return none(state);
}

function onCancel(state: RiderState): LiveStep {
  const first: LiveAction[] = [];

  // `matched` is out already: the driver has to learn that it does not hold.
  if (state.status === 'confirming' && state.attempt) {
    first.push({
      type: 'order',
      order: { kind: 'failed', to: state.attempt.driver, requestId: state.dTag, offerId: state.attempt.offerId, abortKind: 'person' },
    });
  }

  const ended = endSession(state, 'cancelled');
  return { state: ended.state, actions: [...first, ...ended.actions, { type: 'discard' }] };
}

const hooks: LiveHooks = {
  // A rejection that could not be delivered is not tried again: the driver's own deadline applies.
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

    // Accepts that ran out of time, an offer that never turned up.
    const checked = checkPending(s, now);
    return { state: checked.state, actions: [...actions, ...checked.actions] };
  },
};

export function stepRider(state: RiderState, input: LiveInput, now: number): LiveStep {
  switch (input.type) {
    case 'claimResult':
      if (input.purpose !== 'match') return stepShared(state, input, now, hooks);
      // The result of an older attempt, or of one that is over, is of no interest.
      if (state.status !== 'confirming' || input.attempt !== state.attempt?.n || input.ok) return none(state);
      // Not enough relays confirmed: try again shortly, as long as the attempt lasts.
      return { state: { ...state, deadlines: { ...state.deadlines, matchRetryAt: now + LIVE_MATCH_RETRY_SECS } }, actions: [] };

    case 'counterpartClaim':
      return onCounterpartClaim(state, input, now);

    case 'dm':
      if (input.message.type === 'accept') return onAccept(state, input, now);
      if (input.message.type === 'abort') return onAbort(state, input, now);
      return none(state);

    case 'cancel':
      return state.status === 'searching' || state.status === 'confirming' ? onCancel(state) : none(state);

    // Decisions on offers belong to the driver.
    case 'userAccept':
    case 'userReject':
      return none(state);

    default:
      return stepShared(state, input, now, hooks);
  }
}
