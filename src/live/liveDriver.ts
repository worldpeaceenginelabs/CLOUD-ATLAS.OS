// The driver's side of LIVE matching: a pure machine.
//
// stepDriver(state, input, now) → { state, actions }
//
// A driver publishes an offer, sees the riders that are looking, and decides
// on one rider at a time. Accepting puts an `accept` for this rider into the
// driver's claim; the rider's `matched` claim then says that this driver was
// taken, and the driver confirms it with his own (see liveCore.ts). Nothing in
// here knows a timer, a relay or the clock: liveRuntime.ts feeds in what
// happens (and the current time) and carries out the actions.

import type { LocationValue } from '../hexmenu/domains';
import {
  backToSearching,
  claimIdOf,
  declineSearch,
  endSession,
  fits,
  heardPartner,
  liveTimings,
  none,
  noteSighting,
  searchIdOf,
  startSharing,
  stepShared,
  takeClaim,
  type DriverState,
  type LiveAction,
  type LiveCandidate,
  type LiveInput,
  type LiveNoticeCode,
  type LiveStep,
  type LiveTick,
} from './liveCore';

type ClaimInput = Extract<LiveInput, { type: 'counterpartClaim' }>;

function isCoordinate(v: unknown): v is { latitude: number; longitude: number } {
  return !!v && typeof (v as any).latitude === 'number' && typeof (v as any).longitude === 'number';
}

function advanceQueue(state: DriverState): LiveStep {
  const [next, ...rest] = state.candidateQueue;
  // A request that moves up from the line alerts like a new one.
  return {
    state: { ...state, currentOffer: next ?? null, candidateQueue: rest },
    actions: next ? [{ type: 'syncStore' }, { type: 'vibrate' }] : [{ type: 'syncStore' }],
  };
}

/** The rider is no longer a candidate: he withdrew, was taken by another driver, or has gone. */
function dropCandidate(state: DriverState, pubkey: string, notice: LiveNoticeCode = 'request_unavailable'): LiveStep {
  const filtered: DriverState = { ...state, candidateQueue: state.candidateQueue.filter((c) => c.pubkey !== pubkey) };
  if (state.currentOffer?.pubkey !== pubkey) return { state: filtered, actions: [] };
  // The driver was looking at this request: he is told why it is gone.
  return advanceQueue({ ...filtered, currentOffer: null, notice });
}

/** An accept that no relay has confirmed cannot be held against the rider: only one that got out is remembered. */
const abandon = (state: DriverState): DriverState => (state.acceptOut ? declineSearch(state) : state);

const tick: LiveTick = (state, now) => {
  if (state.role !== 'provider') return none(state);

  if (state.status === 'confirming') {
    const { windowAt, silenceAt } = state.deadlines;
    // The whole window without an answer, or the rider has gone quiet.
    const over = (windowAt !== undefined && windowAt <= now) || (silenceAt !== undefined && silenceAt <= now);
    return over ? backToSearching(abandon(state), state.acceptOut ? 'not_selected' : 'request_unavailable', now) : none(state);
  }

  if (state.status !== 'searching') return none(state);
  let s: DriverState = state;
  const actions: LiveAction[] = [];

  // Requests without a heartbeat disappear.
  const gone = [s.currentOffer, ...s.candidateQueue].filter((c): c is LiveCandidate => !!c && c.expiresAt <= now);
  for (const candidate of gone.reverse()) {
    const dropped = dropCandidate(s, candidate.pubkey);
    s = dropped.state as DriverState;
    actions.push(...dropped.actions);
  }

  return { state: s, actions };
};

/** The rider took this driver: the match stands here, and the rider is told by the driver's own claim. */
function confirmMatch(state: DriverState, now: number): LiveStep {
  const matched: DriverState = {
    ...state,
    status: 'matched',
    acceptedAt: undefined,
    acceptOut: undefined,
    candidateQueue: [],
    notice: null,
    oldCells: [],
    deadlines: {},
  };
  return {
    state: startSharing(matched, now),
    actions: [{ type: 'publishClaim', purpose: 'confirm' }, { type: 'syncStore' }, { type: 'vibrate' }],
  };
}

/** While confirming: what the accepted rider's claim says now. */
function onRiderAnswer(state: DriverState, input: ClaimInput, body: any, now: number): LiveStep {
  const offer = state.currentOffer!;

  // A new claim id: the rider has given this attempt up and searches again. That claim is looked at like any other.
  if (input.requestId !== offer.requestId) {
    const back = backToSearching(abandon(state), 'not_selected', now);
    const next = onRequest(back.state as DriverState, input, body, now);
    return { state: next.state, actions: [...back.actions, ...next.actions] };
  }
  if (body?.status === 'cancelled') return backToSearching(abandon(state), 'request_withdrawn', now);
  // While the accept still waits there is nothing the rider could answer: his claim only says that he is still there.
  const waiting = state.acceptedAt === undefined;
  if (body?.status !== 'matched') {
    const heard: DriverState = { ...state, currentOffer: { ...offer, expiresAt: input.expiresAt } };
    return none(waiting ? heard : heardPartner(heard, now));
  }

  // Another driver was taken: nothing against this rider.
  if (body.winnerPubkey !== state.ownPubkey) return backToSearching(state, 'not_selected', now);
  // This driver, but another attempt of his.
  if (body.winnerOfferId !== claimIdOf(state)) return backToSearching(abandon(state), 'not_selected', now);
  // Received within the window.
  if (waiting || now >= state.handshakeUntil!) return none(state);
  return confirmMatch(state, now);
}

/** While searching: a rider's claim. */
function onRequest(state: DriverState, input: ClaimInput, body: any, now: number): LiveStep {
  // A request that was withdrawn or taken goes away at once.
  if (body?.status === 'cancelled') return dropCandidate(state, input.pubkey, 'request_withdrawn');
  if (body?.status === 'matched') return dropCandidate(state, input.pubkey);
  if (body?.status !== 'searching' || !fits(body, state.content)) return none(state);
  if (state.declined.includes(`${input.pubkey}:${searchIdOf(input.requestId)}`)) return none(state);

  const loc = body?.location as LocationValue | undefined;
  if (loc?.geometry === 'route' && (!isCoordinate(loc.from) || !isCoordinate(loc.to))) return none(state);

  const s = noteSighting(state, input.pubkey, now) as DriverState;
  const candidate: LiveCandidate = { pubkey: input.pubkey, requestId: input.requestId, content: body, expiresAt: input.expiresAt };

  // A heartbeat of a request that is known already only moves its end on.
  if (s.currentOffer?.pubkey === input.pubkey) {
    return { state: { ...s, currentOffer: candidate }, actions: s.currentOffer.requestId === input.requestId ? [] : [{ type: 'syncStore' }] };
  }
  if (s.candidateQueue.some((c) => c.pubkey === input.pubkey)) {
    return { state: { ...s, candidateQueue: s.candidateQueue.map((c) => (c.pubkey === input.pubkey ? candidate : c)) }, actions: [] };
  }

  if (s.currentOffer) return { state: { ...s, candidateQueue: [...s.candidateQueue, candidate] }, actions: [] };
  return { state: { ...s, currentOffer: candidate }, actions: [{ type: 'syncStore' }, { type: 'vibrate' }] };
}

function onCounterpartClaim(state: DriverState, input: ClaimInput, now: number): LiveStep {
  const confirming = state.status === 'confirming';
  if (!confirming && state.status !== 'searching') return none(state);
  if (confirming && input.pubkey !== state.peerPubkey) return none(state);

  const s = takeClaim(state, input);
  if (!s) return none(state);

  let body: any;
  try {
    body = JSON.parse(input.content);
  } catch {
    return none(s);
  }

  return confirming ? onRiderAnswer(s, input, body, now) : onRequest(s, input, body, now);
}

export function stepDriver(state: DriverState, input: LiveInput, now: number | null): LiveStep {
  switch (input.type) {
    case 'counterpartClaim':
      return onCounterpartClaim(state, input, now!);

    case 'userAccept': {
      const offer = state.currentOffer;
      if (state.status !== 'searching' || !offer) return none(state);

      // The screen changes with the tap. The window starts when the accept is sent ('acceptSend').
      const confirming: DriverState = {
        ...state,
        status: 'confirming',
        peerPubkey: offer.pubkey,
        acceptedAt: undefined,
        acceptOut: false,
        notice: null,
        handshakeUntil: undefined,
        deadlines: { cellsAt: state.deadlines.cellsAt },
      };
      return { state: confirming, actions: [{ type: 'syncStore' }, { type: 'sendAccept' }] };
    }

    case 'acceptSend': {
      const offer = state.currentOffer;
      if (state.status !== 'confirming' || state.acceptedAt !== undefined || !offer || offer.expiresAt <= now!) return none(state);

      const until = now! + liveTimings.handshakeSecs;
      const sent: DriverState = {
        ...state,
        acceptedAt: now!,
        handshakeUntil: until,
        matchRelays: input.relays,
        deadlines: { windowAt: until, cellsAt: state.deadlines.cellsAt },
      };
      return { state: heardPartner(sent, now!), actions: [{ type: 'publishClaim', purpose: 'accept' }] };
    }

    case 'acceptTimeout':
      if (state.status !== 'confirming' || state.claimNo !== input.claimNo || state.acceptOut) return none(state);
      return backToSearching(state, 'request_unavailable', now);

    case 'userReject': {
      const offer = state.currentOffer;
      if (state.status !== 'searching' || !offer) return none(state);
      // Not shown again for this search. The claim tells the rider, who may search again with another price.
      const declined = declineSearch(state);
      const next = advanceQueue({ ...declined, rejected: [...declined.rejected, searchIdOf(offer.requestId)], currentOffer: null });
      return { state: next.state, actions: [{ type: 'publishClaim', purpose: 'decline' }, ...next.actions] };
    }

    case 'cancel': {
      if (state.status !== 'searching' && state.status !== 'confirming') return none(state);
      const ended = endSession(state, 'cancelled');
      return { state: ended.state, actions: [...ended.actions, { type: 'discard' }] };
    }

    default:
      return stepShared(state, input, now, tick);
  }
}
