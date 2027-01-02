// What the two LIVE machines (liveRider.ts, liveDriver.ts) have in common:
// the state, the inputs and actions, and the deadlines.
//
// Time: a deadline is an ABSOLUTE point in time (unix seconds, as getNow()
// returns them) that lives in the state. One timer in liveRuntime.ts only
// wakes the machine up; the machine itself compares the deadlines with the
// `now` it is given. A timer that fires late (throttled, device asleep) or a
// state that is loaded later therefore needs no special handling.
//
// TWO THINGS ARE SENT, nothing else:
//   - The CLAIM, public and replaceable: who I am looking for, and which state
//     I am in. Whatever a side has to say before the match is in its claim, so
//     there is only ever one newest answer and nothing can arrive "besides" it.
//   - The POSITION, encrypted, between the two partners of a match only. It
//     also ends a match (`cancel`, `done`, `failed`). What has to arrive even
//     when the session is gone leaves the machine as a send ORDER, which
//     liveRuntime.ts keeps until two relays confirmed it.
//
// THE HANDSHAKE. All of it has to happen within 60 s counted from the accept:
//   1. The driver says yes: his claim now carries an `accept` for this rider
//      (encrypted, with the time). He is "confirming".
//   2. The rider takes the FIRST accept he gets, publishes his claim as
//      `matched` naming the driver, and is "confirming".
//   3. The driver sees that claim, is matched and publishes his own `matched`
//      claim naming the rider.
//   4. The rider is matched only when he sees that claim.
// While confirming, each side listens to the partner's claims only. It fails
// when the partner is silent or the 60 s are over; whoever goes back to
// searching takes a new claim id, so that nothing said about the old attempt
// can be taken for the new one.
//
// THE END. Whoever ends is over at once, without waiting for the network. All
// the session collected is destroyed; what is left is a frozen picture of the
// match until "Close".

import type { LiveRecord } from '../orchestrator/appStore';
import type { VehicleDetails } from '../hexmenu/domains';
import { cells3x3, cells5x5, cellsInParent, encode } from '../orchestrator/geohash';
import {
  LIVE_ANYPAY_IDS,
  LIVE_VEHICLE_IDS,
  LIVE_PILLS,
  liveExpiration,
  liveMatchValues,
  type LiveAccept,
  type LivePositionMessage,
} from '../orchestrator/SharedValidationRules';
import { categoryIdsOf } from '../orchestrator/listingView';
import {
  LIVE_HEARTBEAT_LEAD_SECS,
  LIVE_HEARTBEAT_RETRY_SECS,
  LIVE_EXPAND_EMPTY_INTERVAL_SECS,
  LIVE_EXPAND_NOMATCH_INTERVAL_SECS,
  LIVE_OLD_CELL_SECS,
  LIVE_MATCH_RETRY_SECS,
  LIVE_POSITION_RETRY_SECS,
  LIVE_POSITION_INTERVAL_SECS,
  LIVE_HANDSHAKE_SECS,
  liveTimings,
} from './liveTimings';

export const LIVE_MAX_EXPAND_LEVEL = 3;
export const LIVE_G6_PRECISION = 6;
export type LiveStatus = 'searching' | 'confirming' | 'matched' | 'ended' | 'expired' | 'cancelled';

/** Why a session is where it is, when that is worth telling. The view turns the code into a text. */
export type LiveNoticeCode =
  | 'handshake_failed'
  | 'driver_withdrew'
  /** Driver: the rider (a person) withdrew his request. */
  | 'request_withdrawn'
  /** Driver: the request is gone without a person's doing. */
  | 'request_unavailable'
  /** Driver: the rider did not take this offer. */
  | 'not_selected';

/**
 * Why a session is over. A reason that names the other person ("partner_*")
 * is only used when that person acted; everything else is technical.
 */
export type LiveEndReason =
  | 'no_one_nearby'
  | 'partner_aborted'
  | 'partner_done'
  | 'self_aborted'
  | 'self_done';

export interface LiveCandidate {
  pubkey: string;
  requestId: string;
  content: any;
  /** The rider's claim is good until then; a heartbeat moves it on. */
  expiresAt: number;
}

/**
 * The outbox: what the person (or the handshake) has decided and still has to be carried out, although the session
 * that says it may be gone. A message is kept until two relays confirmed it, a block until it is entered.
 */
export interface LiveOrder {
  /**
   * `failed`: the handshake did not stand on the rider's side, although he has published `matched`.
   * `block`: entered on this device only, nothing is sent.
   */
  kind: 'cancel' | 'done' | 'failed' | 'block';
  to: string;
  /** The rider's claim id of this match. */
  requestId: string;
  /** The relays of the match: the message goes over them. */
  relays: string[];
}

export interface Deadlines {
  /** The own claim has to be renewed. */
  heartbeatAt?: number;
  /** The search area grows by one step. */
  expandAt?: number;
  /** The search has run out of areas: without a match the session ends. */
  graceAt?: number;
  /** The handshake window is over. */
  windowAt?: number;
  /** The partner has been silent too long during the handshake. */
  silenceAt?: number;
  /** A `matched` claim is published once more. */
  matchRetryAt?: number;
  /** After a match: the own position (and quick reply) is sent. */
  positionAt?: number;
  /** The search area around an earlier position is dropped. */
  cellsAt?: number;
}

/** A quick reply this side has sent, and how far it got: sent (two relays confirmed) or arrived (the other side's next position says so). */
export interface PillState {
  id: string;
  seq: number;
  status: 'sending' | 'sent' | 'arrived';
}

/** What the two sides tell each other while a match stands. */
export interface ShareState {
  pill: PillState | null;
  /** The highest quick-reply number seen from the other side; sent back as the acknowledgement. */
  seenPillSeq: number;
  partnerPill: { id: string; seq: number; at: number } | null;
  /** The other side's last position; `at` is when he sent it (the event's created_at). */
  partner: { lat: number; lon: number; at: number } | null;
  /** The own position as last sent. */
  own: { lat: number; lon: number } | null;
  /** Rider only: how the driver's vehicle is recognised, as his latest position says. */
  partnerVehicle: VehicleDetails | null;
  /** created_at of the newest event taken from the other side; older ones are ignored. */
  lastPartnerAt: number;
}

/** The handshake a rider is in, or has been in last. */
export interface RiderAttempt {
  driver: string;
  /** The claim id of the driver's offer. */
  offerId: string;
  /** The end of the driver's handshake window: what he says after it does not count. */
  until: number;
}

interface LiveBase {
  ownPubkey: string;
  model: string;
  /** The session. */
  dTag: string;
  /** How often this session went back to searching; see claimIdOf. */
  claimNo: number;
  content: Record<string, any>;
  location: { latitude: number; longitude: number };
  geohash: string;
  expandLevel: 0 | 1 | 2 | 3;
  /** Seconds between two growth steps; shorter while nobody has been seen yet. */
  expandEverySecs: number;
  expiresAt: number;
  status: LiveStatus;
  peerPubkey?: string;
  /** Authors of counterpart claims seen so far (only grows). */
  seen: string[];
  /**
   * created_at of the newest claim taken from each counterpart. Relays hand over old and new claims in any order
   * (also of different claim ids); an older one must never undo what a newer one said.
   */
  newest: Record<string, number>;
  /**
   * Who is not taken again after an attempt that came to nothing. Rider: drivers (pubkey), for this search. Driver:
   * one search of a rider (pubkey:search) he declined, or accepted without a match.
   */
  declined: string[];
  notice: LiveNoticeCode | null;
  endReason: LiveEndReason | null;
  /** The person has blocked the partner of the ride that is over. */
  partnerBlocked?: boolean;
  /** The end of the handshake window, from the accept on. */
  handshakeUntil?: number;
  /** The relays of the match, from the accept on: chosen by the driver. */
  matchRelays?: string[];
  /** Cells of positions the driver has left, still watched for a short while. */
  oldCells: { geohash: string; until: number }[];
  /** The first claim has not got through yet; it is sent again until it does. */
  unsent?: boolean;
  /** Positions and quick replies; set from the match on. */
  share: ShareState | null;
  deadlines: Deadlines;
}

export interface RiderState extends LiveBase {
  role: 'requester';
  attempt: RiderAttempt | null;
  /** The drivers (pubkey) who have declined this search. */
  declinedBy: string[];
}

export interface DriverState extends LiveBase {
  role: 'provider';
  candidateQueue: LiveCandidate[];
  currentOffer: LiveCandidate | null;
  /** When the accept of the current offer was sent. While confirming without it, the accept still waits to be sent. */
  acceptedAt?: number;
  /** Two relays have confirmed a claim that carries the accept. */
  acceptOut?: boolean;
  /** The searches he has declined; his claim names them, so their riders learn of it. */
  rejected: string[];
}

export type LiveState = RiderState | DriverState;

export type ClaimPurpose = 'start' | 'heartbeat' | 'accept' | 'match' | 'confirm' | 'revert' | 'decline';

export type LiveInput =
  | { type: 'claimResult'; purpose: ClaimPurpose; ok: boolean; expiresAt: number; claimNo: number; accept?: boolean }
  /** Time has passed: the machine looks at its deadlines. */
  | { type: 'tick' }
  /** `requestId`: the claim id. `accept`: what a driver's claim says to this rider only. */
  | { type: 'counterpartClaim'; pubkey: string; requestId: string; content: string; createdAt: number; expiresAt: number; accept?: LiveAccept }
  /** The other side has ended the match, or (`failed`) never had it. */
  | { type: 'partnerEnd'; sender: string; matchId: string; end: 'cancel' | 'done' | 'failed' }
  /** The driver's own position, read again before a renewal of his claim. */
  | { type: 'moved'; lat: number; lon: number }
  | { type: 'userAccept' }
  /** Driver: time and relays are there, the waiting accept goes out now. `relays`: the ones of the match. */
  | { type: 'acceptSend'; relays: string[] }
  /** Driver: the accept of this attempt has waited long enough. */
  | { type: 'acceptTimeout'; claimNo: number }
  | { type: 'userReject' }
  /** The partner of a ride that is over has been blocked. */
  | { type: 'partnerBlocked' }
  | { type: 'cancel' }
  | { type: 'dismiss' }
  /** After a match: the person cancels the ride, or the rider confirms the plate (done). */
  | { type: 'userEnd'; kind: 'abort' | 'done' }
  /** A quick reply, by id. */
  | { type: 'userPill'; id: string }
  /** The other side's position event (decrypted). */
  | { type: 'position'; sender: string; matchId: string; createdAt: number; message: LivePositionMessage }
  /** The own position event went out (`ok`: two relays confirmed) — `pillSeq`: the quick reply it carried. */
  | { type: 'positionResult'; ok: boolean; pillSeq?: number; pos?: { lat: number; lon: number } };

export type LiveAction =
  | { type: 'syncStore' }
  /** The executor builds body and tags from the CURRENT state after its own await (claimBody / claimTags). */
  | { type: 'publishClaim'; purpose: ClaimPurpose }
  /** The last claim of a session that is going away: body and tags are complete, no state is read. */
  | { type: 'publishFinal'; claimId: string; tags: string[][]; body: string }
  /** Into the outbox. */
  | { type: 'order'; order: LiveOrder }
  /** Driver: wait for time, relays and a live request, then report back with `acceptSend`; `acceptTimeout` after LIVE_ACCEPT_WAIT_SECS. */
  | { type: 'sendAccept' }
  /** Send the own position and quick reply; the executor reads the device position and builds the message from the state, then reports back with `positionResult`. */
  | { type: 'sendPosition' }
  /**
   * The person is alerted: vibration (long, short, short) and a notification with the phone's tone if the app is not seen (the app around the page decides).
   */
  | { type: 'vibrate' }
  /** The session is over: everything it holds outside this state goes (subscriptions, storage, caches, locks). */
  | { type: 'destroy' }
  /** The picture of the session that is over is closed. */
  | { type: 'discard' };

export interface LiveStep {
  state: LiveState;
  actions: LiveAction[];
}

// ─── helpers used by the executor ──────────────────────────────────────

export const counterTagOf = (s: Pick<LiveState, 'role' | 'model'>): string =>
  `${s.role === 'requester' ? 'offer' : 'need'}-${s.model}`;

export const ownTagOf = (s: Pick<LiveState, 'role' | 'model'>): string =>
  `${s.role === 'requester' ? 'need' : 'offer'}-${s.model}`;

// What the relays are asked for follows from the state alone.

/** The d tag of the own claim: the session, and after a failed handshake a new one each time. */
export const claimIdOf = (s: Pick<LiveState, 'dTag' | 'claimNo'>): string => (s.claimNo === 0 ? s.dTag : `${s.dTag}.${s.claimNo}`);

/** The session a claim id belongs to: the same for every attempt of one search. */
export const searchIdOf = (claimId: string): string => claimId.split('.')[0];

/** The categories of a claim or request. */
export const categoriesOf = (content: Record<string, any>): string[] => categoryIdsOf(content);

export const anypayOf = (content: Record<string, any>): string[] =>
  Array.isArray(content?.anypay) ? content.anypay.filter((id: unknown): id is string => typeof id === 'string' && LIVE_ANYPAY_IDS.includes(id)) : [];

export const vehicleOf = (content: Record<string, any>): string | null =>
  LIVE_VEHICLE_IDS.includes(content?.vehicle) ? content.vehicle : null;

/** The `m` values of what a claim or request names: the same ones a relay is asked for. */
export function matchValuesOf(content: Record<string, any>): string[] {
  const vehicle = vehicleOf(content);
  return vehicle ? liveMatchValues(categoriesOf(content), anypayOf(content), vehicle) : [];
}

/** A request and an offer fit: a common category, a common way to pay and the same vehicle. */
export function fits(a: Record<string, any>, b: Record<string, any>): boolean {
  const categories = categoriesOf(b);
  const anypay = anypayOf(b);
  const vehicle = vehicleOf(b);
  return (
    categoriesOf(a).some((c) => categories.includes(c)) &&
    anypayOf(a).some((p) => anypay.includes(p)) &&
    vehicle !== null &&
    vehicleOf(a) === vehicle
  );
}

/** The cells the search looks at: the area of the current level, and for a moment those around positions just left. */
export function searchCells(s: LiveState): string[] {
  const cells = new Set(discoveryCells(s.geohash, s.expandLevel));
  for (const old of s.oldCells) for (const c of discoveryCells(old.geohash, s.expandLevel)) cells.add(c);
  return [...cells];
}

/** During a handshake: the one person whose claims matter, wherever he is. */
export function watchedPeer(s: LiveState): string | null {
  return s.status === 'confirming' ? (s.peerPubkey ?? null) : null;
}

/** What the driver's claim says to the rider he accepts, before it is encrypted for him. */
export function acceptOf(s: LiveState): { to: string; body: LiveAccept } | null {
  if (s.role !== 'provider' || s.status !== 'confirming' || !s.currentOffer || s.acceptedAt === undefined) return null;
  // The time of the accept, not of the claim: the claim is renewed, the window must not start again.
  return { to: s.currentOffer.pubkey, body: { requestId: s.currentOffer.requestId, since: s.acceptedAt, relays: s.matchRelays! } };
}

/**
 * The body of the own claim; `accept` is acceptOf() encrypted. A confirming rider publishes `matched` (that is what
 * tells the driver); a confirming driver is still `searching` for everybody else.
 */
export function claimBody(s: LiveState, accept?: string): string {
  const status = s.status !== 'confirming' ? s.status : s.role === 'requester' ? 'matched' : 'searching';
  return JSON.stringify({
    ...s.content,
    status,
    winnerPubkey: status === 'matched' ? (s.peerPubkey ?? null) : null,
    winnerOfferId: s.role === 'requester' && status === 'matched' ? (s.attempt?.offerId ?? null) : null,
    winnerRequestId: s.role === 'provider' && status === 'matched' ? (s.currentOffer?.requestId ?? null) : null,
    declines: s.role === 'provider' && s.rejected.length ? s.rejected : undefined,
    accept,
  });
}

/**
 * When a claim made at `createdAt` ends: a `matched` one with the handshake
 * window, every other one after the claim lifetime. null: the window is over,
 * there is nothing to publish.
 */
export function claimExpiry(s: LiveState, createdAt: number): number | null {
  if (s.status !== 'matched' && !(s.status === 'confirming' && s.role === 'requester')) return liveExpiration(createdAt);
  const until = Math.min(s.handshakeUntil ?? 0, createdAt + LIVE_HANDSHAKE_SECS);
  return until > createdAt ? until : null;
}

function filterTags(s: LiveState): string[][] {
  return [
    ['t', ownTagOf(s)],
    ['g', s.geohash],
    ...matchValuesOf(s.content).map((v) => ['m', v]),
  ];
}

export function claimTags(s: LiveState, expiresAt: number): string[][] {
  // The p tag: the rider finds the accept even if the driver is outside the area he searches.
  const accept = acceptOf(s);
  return [...filterTags(s), ...(accept ? [['p', accept.to]] : []), ['expiration', String(expiresAt)]];
}

export function toLiveRecord(s: LiveState): LiveRecord {
  return {
    kind: 'live',
    id: s.dTag,
    role: s.role,
    model: s.model,
    status: s.status,
    peerPubkey: s.peerPubkey,
    location: s.location,
    content: s.content,
    // Driver-only: a requester never has a current offer.
    offer: s.role === 'provider' && s.currentOffer ? { requestId: s.currentOffer.requestId, content: s.currentOffer.content } : null,
    unsent: s.status === 'searching' && !!s.unsent,
    notice: s.notice,
    declines: s.role === 'requester' ? s.declinedBy.length : 0,
    endReason: s.endReason,
    partnerBlocked: s.partnerBlocked,
    share: s.share
      ? {
          own: s.share.own,
          partner: s.share.partner,
          partnerVehicle: s.share.partnerVehicle,
          pill: s.share.pill ? { id: s.share.pill.id, status: s.share.pill.status } : null,
          partnerPill: s.share.partnerPill ? { id: s.share.partnerPill.id, at: s.share.partnerPill.at } : null,
        }
      : null,
  };
}

/** The earliest point in time at which the machine wants to be woken up, or null if it wants nothing. */
export function nextDeadline(s: LiveState): number | null {
  const d = s.deadlines;
  const times: number[] = [];
  for (const t of [d.heartbeatAt, d.expandAt, d.graceAt, d.windowAt, d.silenceAt, d.matchRetryAt, d.positionAt, d.cellsAt]) {
    if (t !== undefined) times.push(t);
  }
  if (s.role === 'provider' && s.status === 'searching') {
    // A request without a heartbeat disappears.
    for (const c of [s.currentOffer, ...s.candidateQueue]) if (c) times.push(c.expiresAt);
  }
  return times.length === 0 ? null : Math.min(...times);
}

// ─── building blocks for the machines ──────────────────────────────────

export const none = (state: LiveState): LiveStep => ({ state, actions: [] });

export function heartbeatAt(expiresAt: number, now: number): number {
  return Math.max(now + 1, expiresAt - LIVE_HEARTBEAT_LEAD_SECS);
}

/**
 * Ends the session. Whatever it collected is dropped; what stays in the state
 * is what the frozen picture shows. The own claim is withdrawn.
 */
export function endSession(state: LiveState, finalStatus: 'ended' | 'expired' | 'cancelled', endReason: LiveEndReason | null = null): LiveStep {
  const common = { status: finalStatus, deadlines: {}, oldCells: [], seen: [], newest: {}, declined: [], notice: null, endReason, handshakeUntil: undefined };
  const next: LiveState =
    state.role === 'provider'
      ? {
          ...state,
          ...common,
          candidateQueue: [],
          acceptedAt: undefined,
          // The matched ride stays on the picture.
          currentOffer: state.status === 'matched' ? state.currentOffer : null,
        }
      : { ...state, ...common };

  return { state: next, actions: [finalClaim(state), { type: 'destroy' }, { type: 'syncStore' }] };
}

/** The last claim of a session that is going away: "withdrawn", so nobody keeps offering or looking for it. */
export function finalClaim(state: LiveState): LiveAction {
  return {
    type: 'publishFinal',
    claimId: claimIdOf(state),
    tags: filterTags(state),
    body: JSON.stringify({ ...state.content, status: 'cancelled', winnerPubkey: null, winnerOfferId: null, winnerRequestId: null }),
  };
}

/** The state with this claim noted as the newest of its author, or null if a newer one (or this one) was taken already. */
export function takeClaim<S extends LiveState>(state: S, input: { pubkey: string; createdAt: number }): S | null {
  if (input.createdAt <= (state.newest[input.pubkey] ?? 0)) return null;
  return { ...state, newest: { ...state.newest, [input.pubkey]: input.createdAt } };
}

/** The partner was heard: the silence is counted from now. */
export function heardPartner<S extends LiveState>(state: S, now: number): S {
  return { ...state, deadlines: { ...state.deadlines, silenceAt: now + liveTimings.silenceSecs } };
}

/** A counterpart claim was seen: the first one makes the search area grow more slowly. */
export function noteSighting(state: LiveState, pubkey: string, now: number): LiveState {
  if (state.seen.includes(pubkey)) return state;

  const first = state.seen.length === 0;
  let s: LiveState = { ...state, seen: [...state.seen, pubkey] };

  if (first) {
    s = { ...s, expandEverySecs: LIVE_EXPAND_NOMATCH_INTERVAL_SECS };
    if (s.status === 'searching' && s.expandLevel < LIVE_MAX_EXPAND_LEVEL) {
      s = { ...s, deadlines: { ...s.deadlines, expandAt: now + LIVE_EXPAND_NOMATCH_INTERVAL_SECS } };
    }
  }
  return s;
}

/** The search area grows again / the end of the search is counted down again after the handshake stood still. */
export function resumeSearch(state: LiveState, now: number): LiveState {
  const deadlines: Deadlines = { ...state.deadlines };
  if (state.expandLevel < LIVE_MAX_EXPAND_LEVEL) deadlines.expandAt = now + state.expandEverySecs;
  // Only a rider's search has an end of its own; a driver ends by hand.
  else if (state.role === 'requester') deadlines.graceAt = now + LIVE_EXPAND_NOMATCH_INTERVAL_SECS;
  return { ...state, deadlines };
}

/** The cells of the given level: the own one, the 3x3, the 5x5 around it, and last the whole parent cell as well. */
export function discoveryCells(geohash: string, level: number): string[] {
  if (level <= 0) return [geohash];
  if (level === 1) return cells3x3(geohash);
  if (level === 2) return cells5x5(geohash);
  return [...new Set([...cellsInParent(geohash), ...cells5x5(geohash)])];
}

function expand(state: LiveState, now: number): LiveState {
  const level = (state.expandLevel + 1) as 1 | 2 | 3;

  const deadlines: Deadlines = { ...state.deadlines };
  if (level >= LIVE_MAX_EXPAND_LEVEL) {
    deadlines.expandAt = undefined;
    if (state.role === 'requester') deadlines.graceAt = now + LIVE_EXPAND_NOMATCH_INTERVAL_SECS;
  } else {
    deadlines.expandAt = now + state.expandEverySecs;
  }

  return { ...state, expandLevel: level, deadlines };
}

/** The role's own deadlines. Runs after the common ones, on the state they left. */
export type LiveTick = (state: LiveState, now: number) => LiveStep;

/** A driver's claim carries his accept, so it is renewed during the handshake as well. */
const renewsClaim = (s: LiveState): boolean => s.status === 'searching' || (s.status === 'confirming' && s.role === 'provider');

function onTick(state: LiveState, now: number, tick: LiveTick): LiveStep {
  let s = state;
  const actions: LiveAction[] = [];

  if (renewsClaim(s) && s.deadlines.heartbeatAt !== undefined && s.deadlines.heartbeatAt <= now) {
    // Cleared until the claim has been answered: a slow publish must not trigger a second one.
    s = { ...s, deadlines: { ...s.deadlines, heartbeatAt: undefined } };
    actions.push({ type: 'publishClaim', purpose: 'heartbeat' });
  }

  if (s.status === 'searching') {
    const d = s.deadlines;

    if (d.graceAt !== undefined && d.graceAt <= now) return endSession(s, 'expired', 'no_one_nearby');

    if (d.expandAt !== undefined && d.expandAt <= now && s.expandLevel < LIVE_MAX_EXPAND_LEVEL) s = expand(s, now);

    if (d.cellsAt !== undefined && d.cellsAt <= now) {
      const oldCells = s.oldCells.filter((c) => c.until > now);
      const cellsAt = oldCells.length ? Math.min(...oldCells.map((c) => c.until)) : undefined;
      s = { ...s, oldCells, deadlines: { ...s.deadlines, cellsAt } };
    }
  }

  if (s.status === 'matched' && s.share && s.deadlines.positionAt !== undefined && s.deadlines.positionAt <= now) {
    // Cleared until the send has reported back: one send at a time.
    s = { ...s, deadlines: { ...s.deadlines, positionAt: undefined } };
    actions.push({ type: 'sendPosition' });
  }

  // A `matched` claim that did not get through is published again: the rider's while confirming, the driver's once matched.
  if (s.deadlines.matchRetryAt !== undefined && s.deadlines.matchRetryAt <= now) {
    s = { ...s, deadlines: { ...s.deadlines, matchRetryAt: undefined } };
    if (s.handshakeUntil !== undefined && now < s.handshakeUntil) {
      actions.push({ type: 'publishClaim', purpose: s.role === 'requester' ? 'match' : 'confirm' });
    }
  }

  const own = tick(s, now);
  return { state: own.state, actions: [...actions, ...own.actions] };
}

/** The driver has moved: his search area moves with him. */
function onMoved(state: LiveState, input: Extract<LiveInput, { type: 'moved' }>, now: number): LiveStep {
  if (state.role !== 'provider' || state.status !== 'searching') return none(state);

  const location = { latitude: input.lat, longitude: input.lon };
  const geohash = encode(input.lat, input.lon, LIVE_G6_PRECISION);
  let s: LiveState = { ...state, location, content: { ...state.content, location: { geometry: 'point', point: location } } };

  if (geohash !== state.geohash) {
    const until = now + LIVE_OLD_CELL_SECS;
    const oldCells = [...s.oldCells.filter((c) => c.geohash !== geohash && c.geohash !== state.geohash), { geohash: state.geohash, until }];
    s = { ...s, geohash, oldCells, deadlines: { ...s.deadlines, cellsAt: Math.min(...oldCells.map((c) => c.until)) } };
  }
  return { state: s, actions: [{ type: 'syncStore' }] };
}

// ─── after the match ───────────────────────────────────────────────────

/** The other side of the match: who, and the id of the match (the rider's claim id). */
export function partnerOf(state: LiveState): { pubkey: string; requestId: string } | null {
  if (state.role === 'requester') {
    return state.attempt ? { pubkey: state.attempt.driver, requestId: claimIdOf(state) } : null;
  }
  return state.currentOffer ? { pubkey: state.currentOffer.pubkey, requestId: state.currentOffer.requestId } : null;
}

/** The person ends the ride: it is over here at once. Telling the partner goes through the outbox. */
function onUserEnd(state: LiveState, kind: 'abort' | 'done'): LiveStep {
  const partner = partnerOf(state);
  if (state.status !== 'matched' || !partner) return none(state);
  // Only the rider completes a ride: he is the one who sees the plate.
  if (kind === 'done' && state.role !== 'requester') return none(state);

  const tell: LiveAction = {
    type: 'order',
    order: { kind: kind === 'abort' ? 'cancel' : 'done', to: partner.pubkey, requestId: partner.requestId, relays: state.matchRelays! },
  };

  const ended = endSession(state, 'ended', kind === 'done' ? 'self_done' : 'self_aborted');
  return { state: ended.state, actions: [tell, ...ended.actions] };
}

/**
 * The driver's ride after the rider has confirmed the plate: it stays stored, so that the way to Pickup and Drop
 * survives a reload, until the driver closes it or offers again.
 */
export const isDriversRide = (s: LiveState): boolean => s.role === 'provider' && s.status === 'ended' && s.endReason === 'partner_done';

/** The other side has ended the match. Nothing is sent back. */
function onPartnerEnd(state: LiveState, input: Extract<LiveInput, { type: 'partnerEnd' }>, now: number): LiveStep {
  const partner = partnerOf(state);
  if (state.status !== 'matched' || !partner || input.sender !== partner.pubkey || input.matchId !== partner.requestId) return none(state);

  if (input.end === 'failed') {
    // Only a rider says this: the match the driver shows never stood on the other side.
    return state.role === 'provider' ? backToSearching(declineSearch(state), 'handshake_failed', now) : none(state);
  }
  const ended = endSession(state, 'ended', input.end === 'done' ? 'partner_done' : 'partner_aborted');
  return { state: ended.state, actions: [...ended.actions, { type: 'vibrate' }] };
}

/** This rider is not offered again for the search he is on: declined, or accepted without a match. */
export function declineSearch(state: DriverState): DriverState {
  const offer = state.currentOffer!;
  return { ...state, declined: [...state.declined, `${offer.pubkey}:${searchIdOf(offer.requestId)}`] };
}

/**
 * The handshake did not hold: the search goes on under a new claim id. A driver moves on to the next rider who is
 * still there.
 */
export function backToSearching(state: LiveState, notice: LiveNoticeCode, now: number | null): LiveStep {
  const cellsAt = state.oldCells.length ? Math.min(...state.oldCells.map((c) => c.until)) : undefined;
  const base = {
    status: 'searching' as const,
    claimNo: state.claimNo + 1,
    peerPubkey: undefined,
    share: null,
    handshakeUntil: undefined,
    notice,
    deadlines: { cellsAt },
  };
  let s: LiveState;
  if (state.role === 'requester') {
    s = { ...state, ...base, attempt: null };
  } else {
    const [next, ...rest] = state.candidateQueue.filter((c) => now === null || c.expiresAt > now);
    s = { ...state, ...base, currentOffer: next ?? null, candidateQueue: rest, acceptedAt: undefined };
  }
  // Deadlines are only set with a validated time; without one the new claim's answer sets them.
  if (now !== null) s = resumeSearch(s, now);
  const actions: LiveAction[] = [{ type: 'syncStore' }, { type: 'publishClaim', purpose: 'revert' }];
  // A request that moves up from the line alerts like a new one.
  if (s.role === 'provider' && s.currentOffer) actions.push({ type: 'vibrate' });
  return { state: s, actions };
}

// ─── positions and quick replies ──────────────────────────────────────

const EMPTY_SHARE: ShareState = { pill: null, seenPillSeq: 0, partnerPill: null, partner: null, own: null, partnerVehicle: null, lastPartnerAt: 0 };

/** The match stands: from now on both sides tell each other where they are. */
export function startSharing(state: LiveState, now: number): LiveState {
  return { ...state, share: state.share ?? { ...EMPTY_SHARE }, deadlines: { ...state.deadlines, positionAt: now } };
}

/** A quick reply goes out with a position of its own, at once (or as soon as there is a validated time). */
function onUserPill(state: LiveState, id: string): LiveStep {
  if (state.status !== 'matched' || !state.share) return none(state);
  if (!(LIVE_PILLS[state.role === 'requester' ? 'requester' : 'provider'] as readonly string[]).includes(id)) return none(state);

  const seq = (state.share.pill?.seq ?? 0) + 1;
  return {
    state: { ...state, share: { ...state.share, pill: { id, seq, status: 'sending' } }, deadlines: { ...state.deadlines, positionAt: undefined } },
    actions: [{ type: 'syncStore' }, { type: 'sendPosition' }],
  };
}

function onPosition(state: LiveState, input: Extract<LiveInput, { type: 'position' }>, now: number): LiveStep {
  if (state.status !== 'matched' || !state.share) return none(state);

  const partner = partnerOf(state);
  if (!partner || input.sender !== partner.pubkey || input.matchId !== partner.requestId) return none(state);
  // Only a newer event counts: relays may hand over an older one late.
  if (input.createdAt <= state.share.lastPartnerAt) return none(state);

  const m = input.message;
  let share: ShareState = { ...state.share, lastPartnerAt: input.createdAt };
  let deadlines = state.deadlines;
  const actions: LiveAction[] = [{ type: 'syncStore' }];

  if (m.pos) share = { ...share, partner: { lat: m.pos.lat, lon: m.pos.lon, at: input.createdAt } };
  if (m.vehicle) share = { ...share, partnerVehicle: m.vehicle };

  // A new quick reply is acknowledged at once, in the next position, instead of up to one interval later.
  if (m.pill && m.pill.seq > share.seenPillSeq) {
    share = { ...share, seenPillSeq: m.pill.seq, partnerPill: { id: m.pill.id, seq: m.pill.seq, at: input.createdAt } };
    deadlines = { ...deadlines, positionAt: now };
    actions.push({ type: 'vibrate' });
  }

  if (m.ack !== undefined && share.pill && share.pill.status !== 'arrived' && m.ack >= share.pill.seq) {
    share = { ...share, pill: { ...share.pill, status: 'arrived' } };
  }

  return { state: { ...state, share, deadlines }, actions };
}

function onPositionResult(state: LiveState, input: Extract<LiveInput, { type: 'positionResult' }>, now: number): LiveStep {
  if (state.status !== 'matched' || !state.share) return none(state);

  const next = now + (input.ok ? LIVE_POSITION_INTERVAL_SECS : LIVE_POSITION_RETRY_SECS);
  // A send that is already due (a quick reply came in meanwhile) stays due.
  const at = state.deadlines.positionAt === undefined ? next : Math.min(state.deadlines.positionAt, next);

  let share = input.pos ? { ...state.share, own: input.pos } : state.share;
  if (input.ok && input.pillSeq !== undefined && share.pill?.seq === input.pillSeq && share.pill.status === 'sending') {
    share = { ...share, pill: { ...share.pill, status: 'sent' } };
  }

  return { state: { ...state, share, deadlines: { ...state.deadlines, positionAt: at } }, actions: [{ type: 'syncStore' }] };
}

/** Everything the two machines handle in the same way. */
export function stepShared(state: LiveState, input: LiveInput, now: number | null, tick: LiveTick): LiveStep {
  // What is over stays as it is; it can only be closed.
  if (state.status === 'ended' || state.status === 'expired' || state.status === 'cancelled') {
    if (input.type === 'partnerBlocked') return { state: { ...state, partnerBlocked: true }, actions: [{ type: 'syncStore' }] };
    return input.type === 'dismiss' ? { state, actions: [{ type: 'discard' }] } : none(state);
  }

  switch (input.type) {
    case 'claimResult': {
      // About a claim of an earlier attempt.
      if (input.claimNo !== state.claimNo) return none(state);

      // A search that was taken up without a validated time gets its deadlines now.
      if (input.purpose === 'revert' && state.status === 'searching' && state.deadlines.expandAt === undefined && state.deadlines.graceAt === undefined) {
        state = resumeSearch(state, now!);
      }

      if (!input.ok) {
        // A claim that did not get through is sent again; search and handshake end at their own deadlines.
        if (renewsClaim(state)) {
          const retry = { ...state, deadlines: { ...state.deadlines, heartbeatAt: now! + LIVE_HEARTBEAT_RETRY_SECS } };
          // Nothing is out yet: the screen says so.
          if (state.expiresAt === 0) return { state: { ...retry, unsent: true }, actions: [{ type: 'syncStore' }] };
          return { state: retry, actions: [] };
        }
        if (state.status === 'confirming' || input.purpose === 'confirm') {
          return { state: { ...state, deadlines: { ...state.deadlines, matchRetryAt: now! + LIVE_MATCH_RETRY_SECS } }, actions: [] };
        }
        return none(state);
      }

      let s = state;
      const actions: LiveAction[] = [];

      // The first claim that is out: from here on the search area grows.
      if (s.expiresAt === 0) {
        s = { ...s, unsent: false, expiresAt: input.expiresAt, expandEverySecs: LIVE_EXPAND_EMPTY_INTERVAL_SECS };
        if (s.status === 'searching') s = { ...s, deadlines: { ...s.deadlines, expandAt: now! + LIVE_EXPAND_EMPTY_INTERVAL_SECS } };
        actions.push({ type: 'syncStore' });
      }
      if (renewsClaim(s)) s = { ...s, expiresAt: input.expiresAt, deadlines: { ...s.deadlines, heartbeatAt: heartbeatAt(input.expiresAt, now!) } };
      if (input.accept && s.role === 'provider' && s.status === 'confirming') s = { ...s, acceptOut: true };

      return { state: s, actions };
    }

    case 'tick':
      return onTick(state, now!, tick);

    case 'moved':
      return onMoved(state, input, now!);

    case 'userEnd':
      return onUserEnd(state, input.kind);

    case 'partnerEnd':
      return onPartnerEnd(state, input, now!);

    case 'userPill':
      return onUserPill(state, input.id);

    case 'position':
      return onPosition(state, input, now!);

    case 'positionResult':
      return onPositionResult(state, input, now!);

    default:
      // 'dismiss' included: a running session is never closed silently.
      return none(state);
  }
}

/**
 * A stored session is judged when the app starts again (deadlines are absolute). What is still running goes on and
 * what the restart interrupted is sent again. What has run out in the meantime is dropped without a picture: a search
 * or offer whose claim has lapsed, a handshake whose window is over. A matched ride never runs out.
 */
export function restoreLive(state: LiveState, now: number): LiveStep {
  const dropped = (first: LiveAction[] = []): LiveStep => ({
    state: { ...state, status: 'expired', deadlines: {} },
    actions: [...first, { type: 'destroy' }, { type: 'discard' }],
  });

  if (state.status === 'cancelled' || state.status === 'expired' || state.status === 'ended') return dropped();
  if (state.status === 'searching' && state.expiresAt <= now) return dropped();

  if (state.status === 'confirming') {
    if (state.role === 'requester' && state.handshakeUntil !== undefined && state.handshakeUntil <= now) {
      // The driver may show the match already: he still has to hear that it did not stand.
      return dropped(state.attempt ? [{ type: 'order', order: { kind: 'failed', to: state.attempt.driver, requestId: claimIdOf(state), relays: state.matchRelays! } }] : []);
    }
    if (state.role === 'provider') {
      if (state.acceptedAt === undefined) {
        if (state.expiresAt <= now) return dropped();
        // The accept is still to be sent: it waits again, with a waiting time of its own.
        return { state: { ...state, deadlines: { cellsAt: state.deadlines.cellsAt } }, actions: [{ type: 'syncStore' }, { type: 'sendAccept' }] };
      }
      if (state.handshakeUntil !== undefined && state.handshakeUntil <= now) return dropped();
    }
  }

  const actions: LiveAction[] = [{ type: 'syncStore' }];
  let s = state;

  if (s.status === 'searching') {
    s = { ...s, deadlines: { ...s.deadlines, heartbeatAt: now } };
  } else if (s.status === 'matched') {
    s = startSharing(s, now);
    if (s.role === 'provider' && s.handshakeUntil !== undefined && now < s.handshakeUntil) {
      s = { ...s, deadlines: { ...s.deadlines, matchRetryAt: now } };
    }
  } else {
    // The handshake goes on: the own claim is published again at once, and the partner gets time to be heard.
    s = heardPartner(s, now);
    s = { ...s, deadlines: { ...s.deadlines, ...(s.role === 'requester' ? { matchRetryAt: now } : { heartbeatAt: now }) } };
  }
  return { state: s, actions };
}

// The times themselves are in liveTimings.ts.
export * from './liveTimings';
