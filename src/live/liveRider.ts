// The rider's side of LIVE matching: a pure machine.
//
// stepRider(state, input, now) → { state, actions }
//
// A rider publishes a request and waits. The first driver's accept that reaches
// him starts the handshake (see liveCore.ts). Nothing in here knows a timer, a
// relay or the clock: liveRuntime.ts feeds in what happens (and the current
// time) and carries out the actions.

import {
  backToSearching,
  claimIdOf,
  endSession,
  fits,
  heardPartner,
  liveTimings,
  none,
  noteSighting,
  startSharing,
  stepShared,
  takeClaim,
  type LiveAction,
  type LiveInput,
  type LiveNoticeCode,
  type LiveStep,
  type LiveTick,
  type RiderState,
} from './liveCore';

type ClaimInput = Extract<LiveInput, { type: 'counterpartClaim' }>;

/**
 * Tells the driver that the handshake did not stand. The rider has published
 * `matched`, so the driver may show the match already and listen to positions
 * only: it is kept and sent until it has arrived.
 */
function tellFailed(state: RiderState): LiveAction[] {
  if (!state.attempt) return [];
  return [{ type: 'order', order: { kind: 'failed', to: state.attempt.driver, requestId: claimIdOf(state) } }];
}

/**
 * Back to searching. `tellDriver`: false if the driver has said himself that he
 * is out.
 */
function failAttempt(state: RiderState, now: number, notice: LiveNoticeCode, tellDriver: boolean): LiveStep {
  const first = tellDriver ? tellFailed(state) : [];
  const back = backToSearching(state, notice, now);
  return { state: back.state, actions: [...first, ...back.actions] };
}

/** While searching: an accept for this request is taken at once; there is no waiting line. */
function onOffer(state: RiderState, input: ClaimInput, body: any, now: number): LiveStep {
  // Only what fits is of interest, whatever a relay hands over.
  if (body?.status !== 'searching' || !fits(state.content, body)) return none(state);

  const s = noteSighting(state, input.pubkey, now) as RiderState;
  const accept = input.accept;
  // An accept for an earlier claim id of this session, or one whose window is over, is not taken.
  if (!accept || accept.requestId !== claimIdOf(s) || now >= accept.since + liveTimings.handshakeSecs) return none(s);

  const until = accept.since + liveTimings.handshakeSecs;
  const confirming: RiderState = {
    ...s,
    status: 'confirming',
    peerPubkey: input.pubkey,
    attempt: { driver: input.pubkey, offerId: input.requestId, code: accept.code },
    notice: null,
    handshakeUntil: until,
    deadlines: { windowAt: until },
  };
  return { state: heardPartner(confirming, now), actions: [{ type: 'syncStore' }, { type: 'publishClaim', purpose: 'match' }] };
}

/** While confirming: what the accepting driver's claim says now. */
function onDriverClaim(state: RiderState, input: ClaimInput, body: any, now: number): LiveStep {
  // A new claim id: he has given this attempt up.
  if (input.requestId !== state.attempt?.offerId) return failAttempt(state, now, 'handshake_failed', false);
  if (body?.status === 'cancelled') return failAttempt(state, now, 'driver_withdrew', false);
  if (body?.status !== 'matched') return none(heardPartner(state, now));

  if (body.winnerPubkey !== state.ownPubkey || body.winnerRequestId !== claimIdOf(state)) {
    return failAttempt(state, now, 'handshake_failed', false);
  }
  const until = state.handshakeUntil ?? 0;
  if (input.createdAt > until || now > until) return none(state);
  return {
    state: startSharing({ ...state, status: 'matched', notice: null, deadlines: {} }, now),
    actions: [{ type: 'syncStore' }],
  };
}

function onCounterpartClaim(state: RiderState, input: ClaimInput, now: number): LiveStep {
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

  return confirming ? onDriverClaim(s, input, body, now) : onOffer(s, input, body, now);
}

function onCancel(state: RiderState): LiveStep {
  const first = state.status === 'confirming' ? tellFailed(state) : [];
  const ended = endSession(state, 'cancelled');
  return { state: ended.state, actions: [...first, ...ended.actions, { type: 'discard' }] };
}

const tick: LiveTick = (state, now) => {
  if (state.role !== 'requester' || state.status !== 'confirming') return none(state);
  const { windowAt, silenceAt } = state.deadlines;
  const over = (windowAt !== undefined && windowAt <= now) || (silenceAt !== undefined && silenceAt <= now);
  return over ? failAttempt(state, now, 'handshake_failed', true) : none(state);
};

export function stepRider(state: RiderState, input: LiveInput, now: number): LiveStep {
  switch (input.type) {
    case 'counterpartClaim':
      return onCounterpartClaim(state, input, now);

    case 'cancel':
      return state.status === 'searching' || state.status === 'confirming' ? onCancel(state) : none(state);

    // Decisions on offers belong to the driver.
    case 'userAccept':
    case 'userReject':
      return none(state);

    default:
      return stepShared(state, input, now, tick);
  }
}
