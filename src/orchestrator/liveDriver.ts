// The driver's side of LIVE matching: a pure machine.
//
// stepDriver(state, input, now) → { state, actions }
//
// A driver publishes an offer, sees the riders that are looking, and decides
// on one rider at a time. Accepting sends the rider an accept message; the
// rider's claim then tells whether this driver won. Nothing in here knows a
// timer, a relay or the clock: the Orchestrator feeds in what happens (and the
// current time) and carries out the actions.

import type { LocationValue } from '../hexmenu/domains';
import {
  endSession,
  none,
  noteSighting,
  queueMessage,
  stepShared,
  type DriverState,
  type LiveCandidate,
  type LiveHooks,
  type LiveInput,
  type LiveStep,
} from './liveCore';

function isCoordinate(v: unknown): v is { latitude: number; longitude: number } {
  return !!v && typeof (v as any).latitude === 'number' && typeof (v as any).longitude === 'number';
}

// An accept message that could not be delivered: the driver can accept again.
const hooks: LiveHooks = {
  gaveUp: (state) =>
    state.role === 'provider'
      ? { state: { ...state, awaitingConfirmation: false }, actions: [{ type: 'syncStore' }] }
      : none(state),
};

function advanceQueue(state: DriverState): LiveStep {
  const [next, ...rest] = state.candidateQueue;
  return {
    state: { ...state, currentOffer: next ?? null, candidateQueue: rest },
    actions: [{ type: 'syncStore' }],
  };
}

function dropCandidate(state: DriverState, pubkey: string): LiveStep {
  const filtered: DriverState = { ...state, candidateQueue: state.candidateQueue.filter((c) => c.pubkey !== pubkey) };
  if (state.currentOffer?.pubkey !== pubkey) return { state: filtered, actions: [] };
  return advanceQueue({ ...filtered, currentOffer: null, awaitingConfirmation: false });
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
    if (body?.winnerPubkey === s.ownPubkey) {
      // heutiges Verhalten, wird in Schritt 3 geändert: any claim that names us as winner counts.
      return endSession({ ...s, peerPubkey: input.pubkey }, 'matched');
    }
    return dropCandidate(s, input.pubkey);
  }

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

export function stepDriver(state: DriverState, input: LiveInput, now: number): LiveStep {
  switch (input.type) {
    case 'counterpartClaim':
      return onCounterpartClaim(state, input, now);

    case 'userAccept': {
      if (!state.currentOffer || state.awaitingConfirmation) return none(state);

      const queued = queueMessage(
        { ...state, awaitingConfirmation: true },
        { type: 'accept', to: state.currentOffer.pubkey, requestId: state.currentOffer.requestId },
        now,
      );
      return { state: queued.state, actions: [{ type: 'syncStore' }, queued.action] };
    }

    case 'userReject': {
      if (!state.currentOffer || state.awaitingConfirmation) return none(state);
      return advanceQueue({ ...state, currentOffer: null });
    }

    // Only a rider receives accept messages.
    case 'dmAccept':
      return none(state);

    default:
      return stepShared(state, input, now, hooks);
  }
}
