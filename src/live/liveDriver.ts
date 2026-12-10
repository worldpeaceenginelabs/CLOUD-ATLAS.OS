// The driver's side of LIVE matching: a pure machine.
//
// stepDriver(state, input, now) → { state, actions }
//
// A driver publishes an offer, sees the riders that are looking, and decides
// on one rider at a time. Accepting sends the rider an accept message that
// names the offer; the rider's `matched` claim then tells whether this driver
// won (see liveCore.ts for the handshake). Nothing in here knows a timer, a
// relay or the clock: the Orchestrator feeds in what happens (and the current
// time) and carries out the actions.

import type { LocationValue } from '../hexmenu/domains';
import {
  endSession,
  finalClaim,
  liveTimings,
  none,
  noteSighting,
  onMatchEnd,
  queueMessage,
  startSharing,
  stepShared,
  type DriverState,
  type LiveAction,
  type LiveCandidate,
  type LiveHooks,
  type LiveInput,
  type LiveStep,
} from './liveCore';

function isCoordinate(v: unknown): v is { latitude: number; longitude: number } {
  return !!v && typeof (v as any).latitude === 'number' && typeof (v as any).longitude === 'number';
}

/** The driver stops waiting for the rider he accepted; the rider stays offered, so he can accept again. */
function release(state: DriverState): DriverState {
  return { ...state, awaitingConfirmation: false, accepting: null, deadlines: { ...state.deadlines, acceptAt: undefined } };
}

function advanceQueue(state: DriverState): LiveStep {
  const [next, ...rest] = state.candidateQueue;
  return {
    state: { ...state, currentOffer: next ?? null, candidateQueue: rest },
    actions: [{ type: 'syncStore' }],
  };
}

/** The rider is no longer a candidate: he withdrew, was taken by another driver, or has gone. */
function dropCandidate(state: DriverState, pubkey: string, notice: 'request_withdrawn' | 'request_unavailable' = 'request_unavailable'): LiveStep {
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
    if (state.role !== 'provider') return none(state);

    // Nobody confirmed in time: the driver lets go. A `matched` that comes late is answered with an abort.
    if (state.accepting && state.deadlines.acceptAt !== undefined && state.deadlines.acceptAt <= now) {
      return { state: release(state), actions: [{ type: 'syncStore' }] };
    }
    return none(state);
  },
};

/** A rider's `matched` claim that names this driver, but the driver is not waiting for him: it is answered with a neutral abort. */
function neutralAbort(state: DriverState, rider: string, requestId: string, now: number): LiveStep {
  const key = `${rider}/${requestId}`;
  if (state.abortsSent.includes(key)) return none(state);

  const queued = queueMessage(
    { ...state, abortsSent: [...state.abortsSent, key].slice(-50) },
    { type: 'abort', to: rider, requestId, offerId: state.dTag, kind: 'technical' },
    now,
  );
  return { state: queued.state, actions: [queued.action] };
}

function onCounterpartClaim(state: DriverState, input: Extract<LiveInput, { type: 'counterpartClaim' }>, now: number): LiveStep {
  if (state.status !== 'searching') return none(state);

  let body: any;
  try {
    body = JSON.parse(input.content);
  } catch {
    return none(state);
  }

  const s = noteSighting(state, input.pubkey, now) as DriverState;

  if (body?.status === 'matched') {
    const namesUs = body?.winnerPubkey === s.ownPubkey && body?.winnerOfferId === s.dTag;

    if (!namesUs) return dropCandidate(s, input.pubkey);

    // It names us, our offer and the rider we are waiting for: the match.
    const a = s.accepting;
    if (a && a.rider === input.pubkey && a.requestId === input.requestId) {
      const matched = endSession({ ...s, peerPubkey: input.pubkey }, 'matched');
      return { state: startSharing(matched.state, now), actions: matched.actions };
    }

    // It names us, but we are not waiting for this rider (we let go, or wait for another): he is told it does not hold.
    if (!input.requestId) return dropCandidate(s, input.pubkey);
    const dropped = dropCandidate(s, input.pubkey);
    const abort = neutralAbort(dropped.state as DriverState, input.pubkey, input.requestId, now);
    return { state: abort.state, actions: [...dropped.actions, ...abort.actions] };
  }

  // A request that was withdrawn goes away at once.
  if (body?.status === 'cancelled') return dropCandidate(s, input.pubkey, 'request_withdrawn');

  if (body?.status && body.status !== 'searching') return { state: s, actions: [] };

  if (s.currentOffer?.pubkey === input.pubkey) return { state: s, actions: [] };
  if (s.candidateQueue.some((c) => c.pubkey === input.pubkey)) return { state: s, actions: [] };

  if (!input.requestId) return { state: s, actions: [] };

  const loc = body?.location as LocationValue | undefined;
  if (loc?.geometry === 'route' && (!isCoordinate(loc.from) || !isCoordinate(loc.to))) {
    return { state: s, actions: [] };
  }

  const candidate: LiveCandidate = { pubkey: input.pubkey, requestId: input.requestId, content: body };

  if (s.currentOffer || s.awaitingConfirmation) {
    return { state: { ...s, candidateQueue: [...s.candidateQueue, candidate] }, actions: [] };
  }

  return { state: { ...s, currentOffer: candidate }, actions: [{ type: 'syncStore' }] };
}

function onDm(state: DriverState, input: Extract<LiveInput, { type: 'dm' }>): LiveStep {
  const m = input.message;
  const a = state.accepting;

  // The only message a driver acts on: the rider he is waiting for withdraws from the handshake.
  if (state.status === 'matched') return onMatchEnd(state, input);
  if (m.type !== 'abort' || !a || state.status !== 'searching') return none(state);
  if (input.sender !== a.rider || m.requestId !== a.requestId || m.offerId !== state.dTag) return none(state);
  if (input.createdAt <= a.since) return none(state);

  // A person withdrew: the request is gone. Otherwise the rider searches on and stays offered.
  if (m.kind === 'person') return dropCandidate(state, a.rider, 'request_withdrawn');
  return { state: release(state), actions: [{ type: 'syncStore' }] };
}

function onCancel(state: DriverState): LiveStep {
  const actions: LiveAction[] = [{ type: 'closeSubs' }, finalClaim(state)];

  // A rider who is being asked is told that the driver has gone.
  if (state.accepting) {
    actions.push({ type: 'sendFinal', to: state.accepting.rider, requestId: state.accepting.requestId, offerId: state.dTag, kind: 'person' });
  }

  actions.push({ type: 'discard' });
  return { state: { ...state, status: 'cancelled', deadlines: {}, candidateQueue: [], currentOffer: null, awaitingConfirmation: false, accepting: null }, actions };
}

export function stepDriver(state: DriverState, input: LiveInput, now: number): LiveStep {
  switch (input.type) {
    case 'counterpartClaim':
      return onCounterpartClaim(state, input, now);

    case 'dm':
      return onDm(state, input);

    case 'userAccept': {
      if (!state.currentOffer || state.awaitingConfirmation) return none(state);

      const n = state.attemptSeq + 1;
      const queued = queueMessage(
        {
          ...state,
          awaitingConfirmation: true,
          notice: null,
          attemptSeq: n,
          accepting: { n, rider: state.currentOffer.pubkey, requestId: state.currentOffer.requestId, since: now },
          deadlines: { ...state.deadlines, acceptAt: now + liveTimings.acceptWaitSecs },
        },
        { type: 'accept', to: state.currentOffer.pubkey, requestId: state.currentOffer.requestId, offerId: state.dTag },
        now,
      );
      return { state: queued.state, actions: [{ type: 'syncStore' }, queued.action] };
    }

    case 'userReject': {
      if (!state.currentOffer || state.awaitingConfirmation) return none(state);
      return advanceQueue({ ...state, currentOffer: null });
    }

    case 'cancel':
      return onCancel(state);

    default:
      return stepShared(state, input, now, hooks);
  }
}
