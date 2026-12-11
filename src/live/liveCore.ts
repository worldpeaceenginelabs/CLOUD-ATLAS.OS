// What the two LIVE machines (liveRider.ts, liveDriver.ts) have in common:
// the state, the inputs and actions, the deadlines and the outbox.
//
// Time: a deadline is an ABSOLUTE point in time (unix seconds, as getNow()
// returns them) that lives in the state. One timer in the Orchestrator only
// wakes the machine up; the machine itself compares the deadlines with the
// `now` it is given. A timer that fires late (throttled, device asleep) or a
// state that is loaded later therefore needs no special handling.
//
// Sending: a message of the running session (accept, rejection) goes into
// `outbox` and is sent once. What has to arrive even when the session is
// already gone (a cancel, a rider's broken handshake) leaves the machine as a
// send ORDER, which the Orchestrator keeps until two relays confirmed it.
//
// THE HANDSHAKE (what rider and driver do, in this order). All of it has to
// happen within 60 s counted from the accept's created_at:
//   1. The driver says yes: an `accept` message with his offer and his match
//      code. He waits.
//   2. The rider takes the FIRST accept whose offer he can verify, rejects all
//      others, publishes his claim as `matched` naming the driver, and shows
//      "confirming".
//   3. The driver sees that claim, shows the match and publishes his own
//      `matched` claim naming the rider.
//   4. The rider shows the match only when he sees the driver's claim. If he
//      does not in time, he searches on and tells the driver (`failed`).
//
// THE END. Whoever ends is over at once, without waiting for the network. All
// the session collected is destroyed; what is left is a frozen picture of the
// match until "Close".

import type { LiveRecord } from '../orchestrator/appStore';
import { cells3x3, cells5x5, cellsInParent, encode } from '../orchestrator/geohash';
import {
  LIVE_ANYPAY_IDS,
  LIVE_HANDSHAKE_SECS,
  LIVE_MESSAGES,
  LIVE_PILLS,
  LIVE_POSITION_INTERVAL_SECS,
  liveExpiration,
  type LiveAbortKind,
  type LiveDmMessage,
  type LiveMessageType,
  type LivePositionMessage,
} from '../orchestrator/SharedValidationRules';
import { categoryIdsOf } from '../orchestrator/listingView';

/** The claim is renewed this long before it ends. */
export const LIVE_HEARTBEAT_LEAD_SECS = 10;
/** A failed renewal is tried again after this pause. */
export const LIVE_HEARTBEAT_RETRY_SECS = 2;
export const LIVE_EXPAND_EMPTY_INTERVAL_SECS = 15;
export const LIVE_EXPAND_NOMATCH_INTERVAL_SECS = 20;
export const LIVE_MAX_EXPAND_LEVEL = 3;
export const LIVE_G6_PRECISION = 6;
/** Pause before a position that did not get through is sent again. */
export const LIVE_POSITION_RETRY_SECS = 5;
/** Pause before a failed publish of a `matched` claim is tried again. */
export const LIVE_MATCH_RETRY_SECS = 2;
/** Accepts a rider keeps while their offers are being looked up. */
export const LIVE_PENDING_MAX = 8;
/** Accept events a rider remembers having dealt with. */
export const LIVE_HANDLED_MAX = 200;
/** After the own position moved into another cell, the old search area is watched this much longer. */
export const LIVE_OLD_CELL_SECS = 30;

/**
 * The waiting times of the handshake. A development tool may shorten them for
 * a test (setLiveTimings); the app never does.
 */
export const liveTimings = {
  /** The whole handshake, counted from the accept. */
  handshakeSecs: LIVE_HANDSHAKE_SECS,
  /** The rider waits this long to learn about an offer he does not know yet. */
  offerCheckSecs: 10,
};

export function setLiveTimings(values: Partial<typeof liveTimings>): void {
  Object.assign(liveTimings, values);
}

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
  | 'connection_lost'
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

/** A message of the running session that is to be sent, or is being sent. */
export interface OutboxEntry {
  id: string;
  type: LiveMessageType;
  to: string;
  requestId: string;
  /** The d tag of the driver's offer the message is about. */
  offerId: string;
  /** For `abort` and `failed`. */
  kind?: LiveAbortKind;
  /** For `accept`. */
  code?: string;
  createdAt: number;
  expiresAt: number;
}

/** Something that has to reach the other side although the session that says it may be gone: kept until two relays confirmed it. */
export interface LiveOrder {
  kind: 'cancel' | 'failed';
  to: string;
  requestId: string;
  offerId: string;
  abortKind?: LiveAbortKind;
}

export interface Deadlines {
  /** The own claim has to be renewed. */
  heartbeatAt?: number;
  /** The search area grows by one step. */
  expandAt?: number;
  /** The search has run out of areas: without a match the session ends. */
  graceAt?: number;
  /** Rider: the handshake with one driver has taken too long. */
  attemptAt?: number;
  /** Rider: `matched` is published once more. */
  matchRetryAt?: number;
  /** Driver: the rider did not take the accept in time. */
  acceptAt?: number;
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
  /** created_at of the newest event taken from the other side; older ones are ignored. */
  lastPartnerAt: number;
}

/** The latest claim of a driver as a rider has seen it. */
export interface KnownOffer {
  offerId: string;
  expiresAt: number;
  status: string;
}

/** An accept message waiting for its turn at the rider. */
export interface AcceptEntry {
  sender: string;
  offerId: string;
  eventId: string;
  /** When the accept was created (the sender's time). */
  createdAt: number;
  /** The accept message itself expires then. */
  expiresAt: number;
  /** Set while the rider waits to learn about the sender's offer: until then. */
  checkUntil?: number;
  /** The driver's match code. */
  code: string;
}

/** The handshake a rider is in, or has been in last. */
export interface RiderAttempt {
  n: number;
  driver: string;
  offerId: string;
  /** `created_at` of the driver's accept that started this attempt: whatever was created before belongs to an earlier one. */
  since: number;
  /** The driver's match code. */
  code: string;
}

/** The accept a driver is waiting to have confirmed. */
export interface DriverAccepting {
  n: number;
  rider: string;
  requestId: string;
  /** `created_at` of the accept: only what was created from then on belongs to this handshake. */
  since: number;
}

interface LiveBase {
  ownPubkey: string;
  model: string;
  dTag: string;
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
  notice: LiveNoticeCode | null;
  endReason: LiveEndReason | null;
  /** The end of the handshake window, from the accept on. */
  handshakeUntil?: number;
  /** Cells of positions the driver has left, still watched for a short while. */
  oldCells: { geohash: string; until: number }[];
  /** Positions and quick replies; set from the match on. */
  share: ShareState | null;
  /** Number of the last handshake attempt (rider: confirming a driver; driver: waiting for a rider). */
  attemptSeq: number;
  deadlines: Deadlines;
  outbox: OutboxEntry[];
  outboxSeq: number;
}

export interface RiderState extends LiveBase {
  role: 'requester';
  /** The latest claim of every driver seen, by pubkey. */
  offers: Record<string, KnownOffer>;
  /** Accepts whose offer is still being looked up. Not a waiting line: the first one that is verified is taken. */
  pending: AcceptEntry[];
  /** Ids of the accept events dealt with. */
  handled: string[];
  attempt: RiderAttempt | null;
}

export interface DriverState extends LiveBase {
  role: 'provider';
  /** Four digits, the same for every accept of this session. */
  matchCode: string;
  candidateQueue: LiveCandidate[];
  currentOffer: LiveCandidate | null;
  awaitingConfirmation: boolean;
  accepting: DriverAccepting | null;
  /** `pubkey/dTag` of the requests this driver rejected: not shown again. */
  declined: string[];
  /** `pubkey/dTag` of the riders who got a neutral abort already. */
  abortsSent: string[];
}

export type LiveState = RiderState | DriverState;

export type ClaimPurpose = 'start' | 'heartbeat' | 'match' | 'confirm' | 'revert';

export type LiveInput =
  | { type: 'claimResult'; purpose: ClaimPurpose; ok: boolean; expiresAt: number; attempt?: number }
  /** Time has passed: the machine looks at its deadlines. */
  | { type: 'tick' }
  /** A tick was due, but there is no validated time. */
  | { type: 'clockLost' }
  | { type: 'counterpartClaim'; pubkey: string; requestId: string | undefined; content: string; createdAt: number; expiresAt: number }
  | { type: 'dm'; sender: string; eventId: string; createdAt: number; expiresAt: number; message: LiveDmMessage }
  /** The other side has ended the match. */
  | { type: 'partnerEnd'; sender: string; matchId: string; end: 'cancel' | 'done' }
  /** The driver's own position, read again before a renewal of his claim. */
  | { type: 'moved'; lat: number; lon: number }
  | { type: 'userAccept' }
  | { type: 'userReject' }
  | { type: 'sendResult'; id: string; ok: boolean }
  | { type: 'cancel' }
  | { type: 'dismiss' }
  /** After a match: the person cancels the ride, or confirms the match code (done). */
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
  | { type: 'publishClaim'; purpose: ClaimPurpose; attempt?: number }
  /** The last claim of a session that is going away: body and tags are complete, no state is read. */
  | { type: 'publishFinal'; dTag: string; tags: string[][]; body: string }
  /** A rejection sent for a session that is going away. */
  | { type: 'sendFinal'; to: string; requestId: string; offerId: string; kind: LiveAbortKind }
  /** Keep and send until two relays confirmed it. */
  | { type: 'order'; order: LiveOrder }
  /** "The ride is done": the position event that says so, sent once. */
  | { type: 'sendEnd'; end: 'done'; to: string; requestId: string }
  /** Send the own position and quick reply; the executor reads the device position and builds the message from the state, then reports back with `positionResult`. */
  | { type: 'sendPosition' }
  /** Ask the relays for this driver's offer; the answer comes back as a `counterpartClaim`. */
  | { type: 'fetchOffer'; pubkey: string; offerId: string }
  /** Send this outbox entry and report back with `sendResult`. */
  | { type: 'send'; entry: OutboxEntry }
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

/** The categories of a claim or request. */
export const categoriesOf = (content: Record<string, any>): string[] => categoryIdsOf(content);

export const anypayOf = (content: Record<string, any>): string[] =>
  Array.isArray(content?.anypay) ? content.anypay.filter((id: unknown): id is string => typeof id === 'string' && LIVE_ANYPAY_IDS.includes(id)) : [];

/** A request and an offer fit: a common category and a common way to pay. */
export function fits(a: Record<string, any>, b: Record<string, any>): boolean {
  const categories = categoriesOf(b);
  const anypay = anypayOf(b);
  return categoriesOf(a).some((c) => categories.includes(c)) && anypayOf(a).some((p) => anypay.includes(p));
}

/** The cells the search looks at: the area of the current level, and for a moment those around positions just left. */
export function searchCells(s: LiveState): string[] {
  const cells = new Set(discoveryCells(s.geohash, s.expandLevel));
  for (const old of s.oldCells) for (const c of discoveryCells(old.geohash, s.expandLevel)) cells.add(c);
  return [...cells];
}

/** The one person whose claim matters during a handshake, wherever he is. */
export function watchedPeer(s: LiveState): string | null {
  if (s.role === 'requester') return s.status === 'confirming' ? (s.attempt?.driver ?? null) : null;
  return s.status === 'searching' ? (s.accepting?.rider ?? null) : null;
}

/** The body of the own claim. `confirming` is published as `matched`: that is what tells the driver. */
export function claimBody(s: LiveState): string {
  const status = s.status === 'confirming' ? 'matched' : s.status;
  return JSON.stringify({
    ...s.content,
    status,
    winnerPubkey: status === 'matched' ? (s.peerPubkey ?? null) : null,
    winnerOfferId: s.role === 'requester' && status === 'matched' ? (s.attempt?.offerId ?? null) : null,
    winnerRequestId: s.role === 'provider' && status === 'matched' ? (s.currentOffer?.requestId ?? null) : null,
  });
}

/**
 * When a claim made at `createdAt` ends: a `matched` one with the handshake
 * window, every other one after the claim lifetime. null: the window is over,
 * there is nothing to publish.
 */
export function claimExpiry(s: LiveState, createdAt: number): number | null {
  if (s.status !== 'matched' && s.status !== 'confirming') return liveExpiration(createdAt);
  const until = Math.min(s.handshakeUntil ?? 0, createdAt + LIVE_HANDSHAKE_SECS);
  return until > createdAt ? until : null;
}

function filterTags(s: LiveState): string[][] {
  return [
    ['t', ownTagOf(s)],
    ['g', s.geohash],
    ...categoriesOf(s.content).map((c) => ['c', c]),
    ...anypayOf(s.content).map((p) => ['y', p]),
  ];
}

export function claimTags(s: LiveState, expiresAt: number): string[][] {
  return [...filterTags(s), ['expiration', String(expiresAt)]];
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
    awaitingConfirmation: s.role === 'provider' ? s.awaitingConfirmation : false,
    matchCode: s.status !== 'matched' ? null : s.role === 'provider' ? s.matchCode : (s.attempt?.code ?? null),
    notice: s.notice,
    endReason: s.endReason,
    share: s.share
      ? {
          own: s.share.own,
          partner: s.share.partner,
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
  for (const t of [d.heartbeatAt, d.expandAt, d.graceAt, d.attemptAt, d.matchRetryAt, d.acceptAt, d.positionAt, d.cellsAt]) {
    if (t !== undefined) times.push(t);
  }
  for (const e of s.outbox) times.push(e.expiresAt);
  if (s.role === 'requester') {
    for (const e of s.pending) {
      times.push(e.expiresAt);
      if (e.checkUntil !== undefined) times.push(e.checkUntil);
    }
  } else if (s.status === 'searching') {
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
  const common = { status: finalStatus, deadlines: {}, outbox: [], oldCells: [], seen: [], notice: null, endReason, handshakeUntil: undefined };
  const next: LiveState =
    state.role === 'provider'
      ? {
          ...state,
          ...common,
          candidateQueue: [],
          declined: [],
          abortsSent: [],
          awaitingConfirmation: false,
          accepting: null,
          // The matched ride stays on the picture.
          currentOffer: state.status === 'matched' ? state.currentOffer : null,
        }
      : { ...state, ...common, offers: {}, pending: [], handled: [] };

  return { state: next, actions: [finalClaim(state), { type: 'destroy' }, { type: 'syncStore' }] };
}

/** The last claim of a session that is going away: "withdrawn", so nobody keeps offering or looking for it. */
export function finalClaim(state: LiveState): LiveAction {
  return {
    type: 'publishFinal',
    dTag: state.dTag,
    tags: filterTags(state),
    body: JSON.stringify({ ...state.content, status: 'cancelled', winnerPubkey: null, winnerOfferId: null, winnerRequestId: null }),
  };
}

/** Puts a message into the outbox and sends it. Each message is sent once. */
export function queueMessage(
  state: LiveState,
  message: { type: LiveMessageType; to: string; requestId: string; offerId: string; kind?: LiveAbortKind; code?: string },
  now: number,
): { state: LiveState; action: LiveAction } {
  const entry: OutboxEntry = {
    id: `m${state.outboxSeq}`,
    ...message,
    createdAt: now,
    expiresAt: now + LIVE_MESSAGES[message.type].lifetimeSecs,
  };

  return {
    state: { ...state, outbox: [...state.outbox, entry], outboxSeq: state.outboxSeq + 1 },
    action: { type: 'send', entry },
  };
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

/** What a machine does beyond the common rules. */
export interface LiveHooks {
  /** A message could not be delivered. */
  gaveUp(state: LiveState, entry: OutboxEntry): LiveStep;
  /** The role's own deadlines. Runs after the common ones, on the state they left. */
  tick(state: LiveState, now: number): LiveStep;
}

function withEntryGone(state: LiveState, id: string): LiveState {
  return { ...state, outbox: state.outbox.filter((e) => e.id !== id) };
}

function onTick(state: LiveState, now: number, hooks: LiveHooks): LiveStep {
  let s = state;
  const actions: LiveAction[] = [];

  if (s.status === 'searching') {
    const d = s.deadlines;

    // With pending accepts nothing expires: one of them may be about to start a handshake.
    if (d.graceAt !== undefined && d.graceAt <= now && !(s.role === 'requester' && s.pending.length > 0) && !(s.role === 'provider' && s.accepting)) {
      return endSession(s, 'expired', 'no_one_nearby');
    }

    if (d.heartbeatAt !== undefined && d.heartbeatAt <= now) {
      // Cleared until the claim has been answered: a slow publish must not trigger a second one.
      s = { ...s, deadlines: { ...s.deadlines, heartbeatAt: undefined } };
      actions.push({ type: 'publishClaim', purpose: 'heartbeat' });
    }

    if (d.expandAt !== undefined && d.expandAt <= now && s.expandLevel < LIVE_MAX_EXPAND_LEVEL) s = expand(s, now);

    if (d.cellsAt !== undefined && d.cellsAt <= now) {
      const oldCells = s.oldCells.filter((c) => c.until > now);
      const cellsAt = oldCells.length ? Math.min(...oldCells.map((c) => c.until)) : undefined;
      s = { ...s, oldCells, deadlines: { ...s.deadlines, cellsAt } };
    }
  }

  if (s.status === 'matched') {
    if (s.share && s.deadlines.positionAt !== undefined && s.deadlines.positionAt <= now) {
      // Cleared until the send has reported back: one send at a time.
      s = { ...s, deadlines: { ...s.deadlines, positionAt: undefined } };
      actions.push({ type: 'sendPosition' });
    }
    // Driver: the confirming claim that did not get through is published again.
    if (s.deadlines.matchRetryAt !== undefined && s.deadlines.matchRetryAt <= now) {
      s = { ...s, deadlines: { ...s.deadlines, matchRetryAt: undefined } };
      if (s.handshakeUntil !== undefined && now < s.handshakeUntil) actions.push({ type: 'publishClaim', purpose: 'confirm' });
    }
  }

  for (const entry of s.outbox) {
    if (entry.expiresAt <= now) {
      const gone = hooks.gaveUp(withEntryGone(s, entry.id), entry);
      s = gone.state;
      actions.push(...gone.actions);
    }
  }

  const own = hooks.tick(s, now);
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

/** The other side of the match: who, and what the messages about this match name. */
export function partnerOf(state: LiveState): { pubkey: string; requestId: string; offerId: string } | null {
  if (state.role === 'requester') {
    return state.attempt ? { pubkey: state.attempt.driver, requestId: state.dTag, offerId: state.attempt.offerId } : null;
  }
  return state.currentOffer ? { pubkey: state.currentOffer.pubkey, requestId: state.currentOffer.requestId, offerId: state.dTag } : null;
}

/**
 * The person ends the ride: it is over here at once. A cancel is kept and sent
 * until it has arrived; "done" is sent once.
 */
function onUserEnd(state: LiveState, kind: 'abort' | 'done'): LiveStep {
  const partner = partnerOf(state);
  if (state.status !== 'matched' || !partner) return none(state);

  const tell: LiveAction =
    kind === 'abort'
      ? { type: 'order', order: { kind: 'cancel', to: partner.pubkey, requestId: partner.requestId, offerId: partner.offerId } }
      : { type: 'sendEnd', end: 'done', to: partner.pubkey, requestId: partner.requestId };

  const ended = endSession(state, 'ended', kind === 'done' ? 'self_done' : 'self_aborted');
  return { state: ended.state, actions: [tell, ...ended.actions] };
}

/** The other side has ended the match. Nothing is sent back. */
function onPartnerEnd(state: LiveState, input: Extract<LiveInput, { type: 'partnerEnd' }>): LiveStep {
  const partner = partnerOf(state);
  if (state.status !== 'matched' || !partner || input.sender !== partner.pubkey || input.matchId !== partner.requestId) return none(state);

  return endSession(state, 'ended', input.end === 'done' ? 'partner_done' : 'partner_aborted');
}

/** The handshake did not hold on one side: whoever believed in the match searches on. */
export function backToSearching(state: LiveState, notice: LiveNoticeCode, now: number): LiveStep {
  const base = {
    status: 'searching' as const,
    peerPubkey: undefined,
    share: null,
    handshakeUntil: undefined,
    notice,
    deadlines: {},
  };
  let s: LiveState =
    state.role === 'requester'
      ? { ...state, ...base, attempt: null }
      : { ...state, ...base, currentOffer: null, awaitingConfirmation: false, accepting: null };
  s = resumeSearch(s, now);
  return { state: s, actions: [{ type: 'syncStore' }, { type: 'publishClaim', purpose: 'revert' }] };
}

// ─── positions and quick replies ──────────────────────────────────────

const EMPTY_SHARE: ShareState = { pill: null, seenPillSeq: 0, partnerPill: null, partner: null, own: null, lastPartnerAt: 0 };

/** The match stands: from now on both sides tell each other where they are. */
export function startSharing(state: LiveState, now: number): LiveState {
  return { ...state, share: state.share ?? { ...EMPTY_SHARE }, deadlines: { ...state.deadlines, positionAt: now } };
}

function onUserPill(state: LiveState, id: string, now: number): LiveStep {
  if (state.status !== 'matched' || !state.share) return none(state);
  if (!(LIVE_PILLS[state.role === 'requester' ? 'requester' : 'provider'] as readonly string[]).includes(id)) return none(state);

  const seq = (state.share.pill?.seq ?? 0) + 1;
  return {
    state: { ...state, share: { ...state.share, pill: { id, seq, status: 'sending' } }, deadlines: { ...state.deadlines, positionAt: now } },
    actions: [{ type: 'syncStore' }],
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

  if (m.pos) share = { ...share, partner: { lat: m.pos.lat, lon: m.pos.lon, at: input.createdAt } };

  // A new quick reply is acknowledged at once, in the next position, instead of up to one interval later.
  if (m.pill && m.pill.seq > share.seenPillSeq) {
    share = { ...share, seenPillSeq: m.pill.seq, partnerPill: { id: m.pill.id, seq: m.pill.seq, at: input.createdAt } };
    deadlines = { ...deadlines, positionAt: now };
  }

  if (m.ack !== undefined && share.pill && share.pill.status !== 'arrived' && m.ack >= share.pill.seq) {
    share = { ...share, pill: { ...share.pill, status: 'arrived' } };
  }

  return { state: { ...state, share, deadlines }, actions: [{ type: 'syncStore' }] };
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
export function stepShared(state: LiveState, input: LiveInput, now: number, hooks: LiveHooks): LiveStep {
  // What is over stays as it is; it can only be closed.
  if (state.status === 'ended' || state.status === 'expired' || state.status === 'cancelled') {
    return input.type === 'dismiss' ? { state, actions: [{ type: 'discard' }] } : none(state);
  }

  switch (input.type) {
    case 'claimResult': {
      if (!input.ok) {
        // No claim at all: the search never started.
        if (input.purpose === 'start') return endSession(state, 'expired', 'connection_lost');
        // A renewal that failed is tried again; the search itself ends at its own deadline.
        if (state.status === 'searching') {
          return { state: { ...state, deadlines: { ...state.deadlines, heartbeatAt: now + LIVE_HEARTBEAT_RETRY_SECS } }, actions: [] };
        }
        if (state.status === 'matched' && input.purpose === 'confirm') {
          return { state: { ...state, deadlines: { ...state.deadlines, matchRetryAt: now + LIVE_MATCH_RETRY_SECS } }, actions: [] };
        }
        return none(state);
      }

      if (state.status !== 'searching') return none(state);
      const deadlines: Deadlines = { ...state.deadlines, heartbeatAt: heartbeatAt(input.expiresAt, now) };

      if (input.purpose === 'start') {
        deadlines.expandAt = now + LIVE_EXPAND_EMPTY_INTERVAL_SECS;
        return {
          state: { ...state, expiresAt: input.expiresAt, expandEverySecs: LIVE_EXPAND_EMPTY_INTERVAL_SECS, deadlines },
          actions: [{ type: 'syncStore' }],
        };
      }
      return { state: { ...state, expiresAt: input.expiresAt, deadlines }, actions: [] };
    }

    case 'tick':
      return onTick(state, now, hooks);

    case 'clockLost':
      // Without a validated time nothing can be published or judged; the Orchestrator asks again shortly.
      return none(state);

    case 'sendResult': {
      const entry = state.outbox.find((e) => e.id === input.id);
      if (!entry) return none(state);
      const gone = withEntryGone(state, entry.id);
      return input.ok ? { state: gone, actions: [] } : hooks.gaveUp(gone, entry);
    }

    case 'moved':
      return onMoved(state, input, now);

    case 'userEnd':
      return onUserEnd(state, input.kind);

    case 'partnerEnd':
      return onPartnerEnd(state, input);

    case 'userPill':
      return onUserPill(state, input.id, now);

    case 'position':
      return onPosition(state, input, now);

    case 'positionResult':
      return onPositionResult(state, input, now);

    default:
      // 'dismiss' included: a running session is never closed silently.
      return none(state);
  }
}

/**
 * A session that was stored and is picked up again (after a reload, or in
 * another window): the deadlines are absolute, so the machine simply goes on.
 * The subscriptions follow from the state; what the reload interrupted is
 * sent again. Nothing ends because of the reload. A session that was already
 * over is not shown again.
 */
export function restoreLive(state: LiveState, now: number): LiveStep {
  if (state.status === 'cancelled' || state.status === 'expired' || state.status === 'ended') {
    return { state, actions: [{ type: 'destroy' }, { type: 'discard' }] };
  }

  const actions: LiveAction[] = [{ type: 'syncStore' }, ...state.outbox.map((entry): LiveAction => ({ type: 'send', entry }))];
  let s = state;

  if (s.status === 'searching') {
    s = { ...s, deadlines: { ...s.deadlines, heartbeatAt: now } };
  } else if (s.status === 'matched') {
    s = startSharing(s, now);
    if (s.role === 'provider' && s.handshakeUntil !== undefined && now < s.handshakeUntil) {
      s = { ...s, deadlines: { ...s.deadlines, matchRetryAt: now } };
    }
  } else if (s.status === 'confirming') {
    // The rider's attempt goes on: `matched` is published again at once.
    s = { ...s, deadlines: { ...s.deadlines, matchRetryAt: now } };
  }
  return { state: s, actions };
}
