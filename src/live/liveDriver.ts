// The driver's side of LIVE matching: a pure machine.
//
// stepDriver(state, input, now) → { state, actions }
//
// A driver publishes an offer, sees the riders that are looking, and decides
// on one rider at a time. Accepting sends the rider an accept message with the
// match code; the rider's `matched` claim then says that this driver was
// taken, and the driver confirms it with his own (see liveCore.ts). Nothing in
// here knows a timer, a relay or the clock: the Orchestrator feeds in what
// happens (and the current time) and carries out the actions.

import type { LocationValue } from '../hexmenu/domains';
import {
  backToSearching,
  endSession,
  fits,
  liveTimings,
  none,
  noteSighting,
  queueMessage,
  startSharing,
  stepShared,
  type DriverState,
  type LiveAction,
  type LiveCandidate,
  type LiveHooks,
  type LiveInput,
  type LiveNoticeCode,
  type LiveStep,
} from './liveCore';

function isCoordinate(v: unknown): v is { latitude: number; longitude: number } {
  return !!v && typeof (v as any).latitude === 'number' && typeof (v as any).longitude === 'number';
}

const keyOf = (pubkey: string, requestId: string) => `${pubkey}/${requestId}`;

/** The driver stops waiting for the rider he accepted; the rider stays offered, so he can accept again. */
function release(state: DriverState): DriverState {
  return { ...state, awaitingConfirmation: false, accepting: null, handshakeUntil: undefined, deadlines: { ...state.deadlines, acceptAt: undefined } };
}

function advanceQueue(state: DriverState): LiveStep {
  const [next, ...rest] = state.candidateQueue;
  return {
    state: { ...state, currentOffer: next ?? null, candidateQueue: rest },
    actions: [{ type: 'syncStore' }],
  };
}

/** The rider is no longer a candidate: he withdrew, was taken by another driver, or has gone. */
function dropCandidate(state: DriverState, pubkey: string, notice: LiveNoticeCode = 'request_unavailable'): LiveStep {
  const filtered: DriverState = { ...state, candidateQueue: state.candidateQueue.filter((c) => c.pubkey !== pubkey) };
  if (state.currentOffer?.pubkey !== pubkey) return { state: filtered, actions: [] };
  // The driver was looking at this request: he is told why it is gone.
  return advanceQueue({ ...release(filtered), currentOffer: null, notice });
}

const hooks: LiveHooks = {
  gaveUp(state, entry) {
    // An accept that no relay confirmed: the driver can accept again.
    if (state.role === 'provider' && entry.type === 'accept' && state.accepting?.rider === entry.to) {
      return { state: release(state), actions: [{ type: 'syncStore' }] };
    }
    return none(state);
  },

  tick(state, now) {
    if (state.role !== 'provider' || state.status !== 'searching') return none(state);
    let s: DriverState = state;
    const actions: LiveAction[] = [];

    // The rider did not take the accept in time. A `matched` that comes late is answered with an abort.
    if (s.accepting && s.deadlines.acceptAt !== undefined && s.deadlines.acceptAt <= now) {
      s = { ...release(s), notice: 'not_selected' };
      actions.push({ type: 'syncStore' });
    }

    // Requests without a heartbeat disappear.
    const gone = [s.currentOffer, ...s.candidateQueue].filter((c): c is LiveCandidate => !!c && c.expiresAt <= now);
    for (const candidate of gone.reverse()) {
      const dropped = dropCandidate(s, candidate.pubkey);
      s = dropped.state as DriverState;
      actions.push(...dropped.actions);
    }

    return { state: s, actions };
  },
};

/** A rider's `matched` claim that names this driver, but the driver is not waiting for him: it is answered with a neutral abort. */
function neutralAbort(state: DriverState, rider: string, requestId: string, now: number): LiveStep {
  const key = keyOf(rider, requestId);
  if (state.abortsSent.includes(key)) return none(state);

  const queued = queueMessage(
    { ...state, abortsSent: [...state.abortsSent, key].slice(-50) },
    { type: 'abort', to: rider, requestId, offerId: state.dTag, kind: 'technical' },
    now,
  );
  return { state: queued.state, actions: [queued.action] };
}

/** The rider took this driver: the match stands here, and the rider is told by the driver's own claim. */
function confirmMatch(state: DriverState, now: number): LiveStep {
  const matched: DriverState = {
    ...state,
    status: 'matched',
    peerPubkey: state.currentOffer!.pubkey,
    awaitingConfirmation: false,
    accepting: null,
    candidateQueue: [],
    notice: null,
    oldCells: [],
    deadlines: {},
  };
  return {
    state: startSharing(matched, now),
    actions: [{ type: 'publishClaim', purpose: 'confirm' }, { type: 'syncStore' }],
  };
}

function onCounterpartClaim(state: DriverState, input: Extract<LiveInput, { type: 'counterpartClaim' }>, now: number): LiveStep {
  if (state.status !== 'searching') return none(state);

  let body: any;
  try {
    body = JSON.parse(input.content);
  } catch {
    return none(state);
  }

  const a = state.accepting;

  if (body?.status === 'matched') {
    const namesUs = body?.winnerPubkey === state.ownPubkey && body?.winnerOfferId === state.dTag;
    if (!namesUs) return dropCandidate(state, input.pubkey);

    // It names us, our offer and the rider we are waiting for, and it was made after our accept.
    if (
      a &&
      a.rider === input.pubkey &&
      a.requestId === input.requestId &&
      state.currentOffer?.pubkey === input.pubkey &&
      input.createdAt >= a.since &&
      now < (state.handshakeUntil ?? 0)
    ) {
      return confirmMatch(state, now);
    }

    // It names us, but we are not waiting for this rider (we let go, or wait for another): he is told it does not hold.
    const dropped = dropCandidate(state, input.pubkey);
    if (!input.requestId) return dropped;
    const abort = neutralAbort(dropped.state as DriverState, input.pubkey, input.requestId, now);
    return { state: abort.state, actions: [...dropped.actions, ...abort.actions] };
  }

  // A request that was withdrawn goes away at once.
  if (body?.status === 'cancelled') return dropCandidate(state, input.pubkey, 'request_withdrawn');

  if (body?.status && body.status !== 'searching') return { state, actions: [] };

  if (!input.requestId || !fits(body, state.content)) return none(state);
  if (state.declined.includes(keyOf(input.pubkey, input.requestId))) return none(state);

  const loc = body?.location as LocationValue | undefined;
  if (loc?.geometry === 'route' && (!isCoordinate(loc.from) || !isCoordinate(loc.to))) return none(state);

  const s = noteSighting(state, input.pubkey, now) as DriverState;
  const candidate: LiveCandidate = { pubkey: input.pubkey, requestId: input.requestId, content: body, expiresAt: input.expiresAt };
  const fresh = (c: LiveCandidate) => (c.pubkey === input.pubkey && c.requestId === input.requestId ? candidate : c);

  // A heartbeat of a request that is known already only moves its end on.
  if (s.currentOffer?.pubkey === input.pubkey) {
    // The rider the driver is waiting for keeps the request id he accepted.
    if (s.awaitingConfirmation) return { state: { ...s, currentOffer: fresh(s.currentOffer) }, actions: [] };
    return { state: { ...s, currentOffer: candidate }, actions: s.currentOffer.requestId === input.requestId ? [] : [{ type: 'syncStore' }] };
  }
  if (s.candidateQueue.some((c) => c.pubkey === input.pubkey)) {
    return { state: { ...s, candidateQueue: s.candidateQueue.map((c) => (c.pubkey === input.pubkey ? candidate : c)) }, actions: [] };
  }

  if (s.currentOffer) return { state: { ...s, candidateQueue: [...s.candidateQueue, candidate] }, actions: [] };
  return { state: { ...s, currentOffer: candidate }, actions: [{ type: 'syncStore' }] };
}

function onDm(state: DriverState, input: Extract<LiveInput, { type: 'dm' }>, now: number): LiveStep {
  const m = input.message;
  if ((m.type !== 'abort' && m.type !== 'failed') || m.offerId !== state.dTag) return none(state);

  if (state.status === 'matched') {
    // Only the matched rider, about this match.
    if (input.sender !== state.currentOffer?.pubkey || m.requestId !== state.currentOffer.requestId) return none(state);
    // The match never stood on the rider's side.
    return backToSearching(state, m.kind === 'person' ? 'request_withdrawn' : 'handshake_failed', now);
  }

  const a = state.accepting;
  if (state.status !== 'searching' || !a) return none(state);
  if (input.sender !== a.rider || m.requestId !== a.requestId || input.createdAt < a.since) return none(state);

  // A person withdrew: the request is gone. Otherwise the rider searches on and stays offered.
  if (m.kind === 'person') return dropCandidate(state, a.rider, 'request_withdrawn');
  return { state: { ...release(state), notice: 'not_selected' }, actions: [{ type: 'syncStore' }] };
}

function onCancel(state: DriverState): LiveStep {
  const first: LiveAction[] = [];

  // A rider who is being asked is told that the driver has gone.
  if (state.accepting) {
    first.push({ type: 'sendFinal', to: state.accepting.rider, requestId: state.accepting.requestId, offerId: state.dTag, kind: 'person' });
  }

  const ended = endSession(state, 'cancelled');
  return { state: ended.state, actions: [...first, ...ended.actions, { type: 'discard' }] };
}

export function stepDriver(state: DriverState, input: LiveInput, now: number): LiveStep {
  switch (input.type) {
    case 'counterpartClaim':
      return onCounterpartClaim(state, input, now);

    case 'dm':
      return onDm(state, input, now);

    case 'userAccept': {
      const offer = state.currentOffer;
      if (state.status !== 'searching' || !offer || state.awaitingConfirmation) return none(state);

      const n = state.attemptSeq + 1;
      const until = now + liveTimings.handshakeSecs;
      const queued = queueMessage(
        {
          ...state,
          awaitingConfirmation: true,
          notice: null,
          attemptSeq: n,
          accepting: { n, rider: offer.pubkey, requestId: offer.requestId, since: now },
          handshakeUntil: until,
          deadlines: { ...state.deadlines, acceptAt: until },
        },
        { type: 'accept', to: offer.pubkey, requestId: offer.requestId, offerId: state.dTag, code: state.matchCode },
        now,
      );
      return { state: queued.state, actions: [{ type: 'syncStore' }, queued.action] };
    }

    case 'userReject': {
      const offer = state.currentOffer;
      if (state.status !== 'searching' || !offer || state.awaitingConfirmation) return none(state);

      // Not shown again, and the rider is told.
      const declined = [...state.declined, keyOf(offer.pubkey, offer.requestId)];
      const queued = queueMessage(
        { ...state, declined, currentOffer: null },
        { type: 'abort', to: offer.pubkey, requestId: offer.requestId, offerId: state.dTag, kind: 'technical' },
        now,
      );
      const next = advanceQueue(queued.state as DriverState);
      return { state: next.state, actions: [queued.action, ...next.actions] };
    }

    case 'cancel':
      return state.status === 'searching' ? onCancel(state) : none(state);

    default:
      return stepShared(state, input, now, hooks);
  }
}
