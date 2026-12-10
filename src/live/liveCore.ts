// What the two LIVE machines (liveRider.ts, liveDriver.ts) have in common:
// the state, the inputs and actions, the deadlines and the outbox.
//
// Time: a deadline is an ABSOLUTE point in time (unix seconds, as getNow()
// returns them) that lives in the state. One timer in the Orchestrator only
// wakes the machine up; the machine itself compares the deadlines with the
// `now` it is given. A timer that fires late (throttled, device asleep) or a
// state that is loaded later therefore needs no special handling.
//
// Sending: everything a machine wants to send goes into `outbox` first and is
// carried out from there, until it has been delivered, given up, or its
// lifetime is over. The state is complete in itself: nothing the machine
// still has to do lives anywhere else.
//
// THE HANDSHAKE (what rider and driver do, in this order):
//   1. The driver says yes: an `accept` message that names the driver's offer.
//      He shows "waiting" and gives up after `acceptWaitSecs`.
//   2. The rider's client checks that the sender really has a current offer
//      with that id, takes one accept at a time, and publishes its claim as
//      `matched` with the driver and the offer id as winner. The rider shows
//      "confirming". Once at least two relays confirmed that claim, he shows
//      the match. If that does not work within `attemptSecs` he goes back to
//      searching and tells the driver with a neutral `abort`.
//   3. The driver sees the `matched` claim, checks that it names him, his
//      offer and the rider he is waiting for, and shows the match.
// The last message is the rider's. A driver who has given up in the meantime
// answers a late `matched` with a neutral `abort`; the rider goes back to
// searching. Every attempt has a number; the result of an older attempt is
// thrown away.

import type { LiveRecord } from '../orchestrator/appStore';
import { cells3x3, cells5x5, cellsInParent } from '../orchestrator/geohash';
import {
  LIVE_MESSAGES,
  LIVE_PILLS,
  LIVE_POSITION_INTERVAL_SECS,
  type LiveAbortKind,
  type LiveDmMessage,
  type LiveMessageType,
  type LivePositionMessage,
} from '../orchestrator/SharedValidationRules';

/** The claim is renewed this long before it ends. */
export const LIVE_HEARTBEAT_LEAD_SECS = 10;
/** A failed renewal is tried again after this pause. */
export const LIVE_HEARTBEAT_RETRY_SECS = 2;
export const LIVE_EXPAND_EMPTY_INTERVAL_SECS = 15;
export const LIVE_EXPAND_NOMATCH_INTERVAL_SECS = 20;
export const LIVE_MAX_EXPAND_LEVEL = 3;
export const LIVE_G6_PRECISION = 6;
/** Pause between two tries to send one message. */
export const LIVE_OUTBOX_RETRY_SECS = 5;
/** Tries per message unless said otherwise. 1 = sent once and, if that fails, given up. */
export const LIVE_OUTBOX_MAX_ATTEMPTS = 1;
/** Tries for an abort message: it is cheap and the other side should learn of it. */
export const LIVE_ABORT_MAX_ATTEMPTS = 3;
/** Accepts a rider keeps waiting for their turn. */
export const LIVE_ACCEPT_QUEUE_MAX = 8;
/** Accept events a rider remembers having dealt with. */
export const LIVE_HANDLED_MAX = 200;

/**
 * The waiting times of the handshake. A development tool may shorten them for
 * a test (setLiveTimings); the app never does.
 */
export const liveTimings = {
  /** The driver waits this long for the rider's `matched`. */
  acceptWaitSecs: 30,
  /** The rider tries this long to get `matched` confirmed by two relays. */
  attemptSecs: 30,
  /** The rider waits this long to learn about an offer he does not know yet. */
  offerCheckSecs: 10,
  /** Pause before the rider publishes `matched` again. */
  matchRetrySecs: 2,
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
  /** Driver: the request is gone without a person's doing (taken by another driver, or the handshake did not hold). */
  | 'request_unavailable';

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
}

/** A message that is to be sent, or is being sent. */
export interface OutboxEntry {
  id: string;
  type: LiveMessageType;
  to: string;
  requestId: string;
  /** The d tag of the driver's offer the message is about. */
  offerId: string;
  /** Only for `abort`. */
  kind?: LiveAbortKind;
  attempts: number;
  maxAttempts: number;
  /** When the next try is due. null while a send is running. */
  nextAt: number | null;
  /** After this the message is given up. */
  expiresAt: number;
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
  /** Driver: nobody has confirmed the accept in time. */
  acceptAt?: number;
  /** After a match: the own position (and quick reply) is sent. */
  positionAt?: number;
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
}

/** The handshake a rider is in, or has been in last. */
export interface RiderAttempt {
  n: number;
  driver: string;
  offerId: string;
  /** `created_at` of the driver's accept that started this attempt: an abort created before it belongs to an earlier attempt. */
  since: number;
}

/** The accept a driver is waiting to have confirmed. */
export interface DriverAccepting {
  n: number;
  rider: string;
  requestId: string;
  /** When the accept was made: an abort created before that belongs to an earlier handshake. */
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
  /** After a match: this side ended it and the message is on its way. */
  ending: { kind: 'abort' | 'done'; failed: boolean } | null;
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
  acceptQueue: AcceptEntry[];
  /** Ids of the accept events dealt with. */
  handled: string[];
  attempt: RiderAttempt | null;
}

export interface DriverState extends LiveBase {
  role: 'provider';
  candidateQueue: LiveCandidate[];
  currentOffer: LiveCandidate | null;
  awaitingConfirmation: boolean;
  accepting: DriverAccepting | null;
  /** `pubkey/dTag` of the riders who got a neutral abort already. */
  abortsSent: string[];
}

export type LiveState = RiderState | DriverState;

export type ClaimPurpose = 'start' | 'heartbeat' | 'match' | 'revert';

export type LiveInput =
  | { type: 'claimResult'; purpose: ClaimPurpose; ok: boolean; expiresAt: number; attempt?: number }
  /** Time has passed: the machine looks at its deadlines. */
  | { type: 'tick' }
  /** A tick was due, but there is no validated time. */
  | { type: 'clockLost' }
  | { type: 'counterpartClaim'; pubkey: string; requestId: string | undefined; content: string; expiresAt: number }
  | { type: 'dm'; sender: string; eventId: string; createdAt: number; expiresAt: number; message: LiveDmMessage }
  | { type: 'userAccept' }
  | { type: 'userReject' }
  | { type: 'sendResult'; id: string; ok: boolean }
  | { type: 'cancel' }
  | { type: 'dismiss' }
  /** After a match: the person ends the ride (cancels it, or says it is done). Also the "retry" after a failed delivery. */
  | { type: 'userEnd'; kind: 'abort' | 'done' }
  /** A quick reply, by id. */
  | { type: 'userPill'; id: string }
  /** The other side's position event (decrypted). */
  | { type: 'position'; sender: string; matchId: string; createdAt: number; message: LivePositionMessage }
  /** The own position event went out (`ok`: two relays confirmed) — `pillSeq`: the quick reply it carried. */
  | { type: 'positionResult'; ok: boolean; pillSeq?: number };

export type LiveAction =
  | { type: 'syncStore' }
  /** The executor builds body and tags from the CURRENT state after its own await (claimBody / claimTags). */
  | { type: 'publishClaim'; purpose: ClaimPurpose; attempt?: number }
  /** The last claim of a session that is going away: body and tags are complete, no state is read. */
  | { type: 'publishFinal'; dTag: string; t: string; g: string; body: string }
  /** A message sent for a session that is going away. */
  | { type: 'sendFinal'; to: string; requestId: string; offerId: string; kind: LiveAbortKind }
  /** Send the own position and quick reply; the executor reads the device position and builds the message from the state, then reports back with `positionResult`. */
  | { type: 'sendPosition' }
  | { type: 'startDiscovery' }
  | { type: 'startDmListener' }
  | { type: 'updateDiscovery'; counterTag: string; cells: string[] }
  /** Ask the relays for this driver's offer; the answer comes back as a `counterpartClaim`. */
  | { type: 'fetchOffer'; pubkey: string; offerId: string }
  | { type: 'closeDiscovery' }
  | { type: 'closeSubs' }
  /** Send this outbox entry and report back with `sendResult`. */
  | { type: 'send'; entry: OutboxEntry }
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

/** The body of the own claim. `confirming` is published as `matched`: that is what tells the driver. */
export function claimBody(s: LiveState): string {
  return JSON.stringify({
    ...s.content,
    status: s.status === 'confirming' ? 'matched' : s.status,
    winnerPubkey: s.peerPubkey ?? null,
    winnerOfferId: s.role === 'requester' ? (s.attempt?.offerId ?? null) : null,
  });
}

export function claimTags(s: LiveState, expiresAt: number): string[][] {
  return [
    ['t', ownTagOf(s)],
    ['g', s.geohash],
    ['expiration', String(expiresAt)],
  ];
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
    notice: s.notice,
    endReason: s.endReason,
    ending: s.ending,
    share: s.share
      ? {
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
  for (const t of [d.heartbeatAt, d.expandAt, d.graceAt, d.attemptAt, d.matchRetryAt, d.acceptAt, d.positionAt]) {
    if (t !== undefined) times.push(t);
  }
  for (const e of s.outbox) {
    times.push(e.expiresAt);
    if (e.nextAt !== null) times.push(e.nextAt);
  }
  if (s.role === 'requester') {
    for (const e of s.acceptQueue) {
      times.push(e.expiresAt);
      if (e.checkUntil !== undefined) times.push(e.checkUntil);
    }
  }
  return times.length === 0 ? null : Math.min(...times);
}

// ─── building blocks for the machines ──────────────────────────────────

export const none = (state: LiveState): LiveStep => ({ state, actions: [] });

export function heartbeatAt(expiresAt: number, now: number): number {
  return Math.max(now + 1, expiresAt - LIVE_HEARTBEAT_LEAD_SECS);
}

/** Ends the session with a final status. */
export function endSession(state: LiveState, finalStatus: 'matched' | 'ended' | 'expired' | 'cancelled', endReason: LiveEndReason | null = null): LiveStep {
  const common = { status: finalStatus, deadlines: {}, outbox: [], endReason, ending: null, share: finalStatus === 'matched' ? state.share : null };
  const next: LiveState =
    state.role === 'provider'
      ? {
          ...state,
          ...common,
          candidateQueue: [],
          awaitingConfirmation: false,
          accepting: null,
          // On a won match the current offer IS the matched ride and stays.
          currentOffer: finalStatus === 'matched' ? state.currentOffer : null,
        }
      : { ...state, ...common, acceptQueue: [] };

  // A match keeps listening for messages; everything else is over.
  const stop: LiveAction = finalStatus === 'matched' ? { type: 'closeDiscovery' } : { type: 'closeSubs' };
  return { state: next, actions: [stop, { type: 'syncStore' }] };
}

/** The last claim of a session that is going away: "withdrawn", so nobody keeps offering or looking for it. */
export function finalClaim(state: LiveState): LiveAction {
  return {
    type: 'publishFinal',
    dTag: state.dTag,
    t: ownTagOf(state),
    g: state.geohash,
    body: JSON.stringify({ ...state.content, status: 'cancelled', winnerPubkey: null, winnerOfferId: null }),
  };
}

/** Puts a message into the outbox and sends it for the first time. */
export function queueMessage(
  state: LiveState,
  message: { type: LiveMessageType; to: string; requestId: string; offerId: string; kind?: LiveAbortKind },
  now: number,
): { state: LiveState; action: LiveAction } {
  const entry: OutboxEntry = {
    id: `m${state.outboxSeq}`,
    ...message,
    attempts: 1,
    maxAttempts: message.type === 'accept' ? LIVE_OUTBOX_MAX_ATTEMPTS : LIVE_ABORT_MAX_ATTEMPTS,
    nextAt: null,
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
  if (state.expandLevel >= LIVE_MAX_EXPAND_LEVEL) deadlines.graceAt = now + LIVE_EXPAND_NOMATCH_INTERVAL_SECS;
  else deadlines.expandAt = now + state.expandEverySecs;
  return { ...state, deadlines };
}

/** The cells the search looks at on the given level: the own one, the 3x3, the 5x5 around it, the parent. */
export function discoveryCells(geohash: string, level: number): string[] {
  return level <= 0 ? [geohash] : level === 1 ? cells3x3(geohash) : level === 2 ? cells5x5(geohash) : cellsInParent(geohash);
}

function expand(state: LiveState, now: number): LiveStep {
  const level = (state.expandLevel + 1) as 1 | 2 | 3;
  const cells = discoveryCells(state.geohash, level);

  const deadlines: Deadlines = { ...state.deadlines };
  if (level >= LIVE_MAX_EXPAND_LEVEL) {
    deadlines.expandAt = undefined;
    deadlines.graceAt = now + LIVE_EXPAND_NOMATCH_INTERVAL_SECS;
  } else {
    deadlines.expandAt = now + state.expandEverySecs;
  }

  return {
    state: { ...state, expandLevel: level, deadlines },
    actions: [{ type: 'updateDiscovery', counterTag: counterTagOf(state), cells }],
  };
}

/** What a machine does beyond the common rules. */
export interface LiveHooks {
  /** A message could not be delivered after all. */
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

    if (d.graceAt !== undefined && d.graceAt <= now) return endSession(s, 'expired', 'no_one_nearby');

    if (d.heartbeatAt !== undefined && d.heartbeatAt <= now) {
      // Cleared until the claim has been answered: a slow publish must not trigger a second one.
      s = { ...s, deadlines: { ...s.deadlines, heartbeatAt: undefined } };
      actions.push({ type: 'publishClaim', purpose: 'heartbeat' });
    }

    if (d.expandAt !== undefined && d.expandAt <= now && s.expandLevel < LIVE_MAX_EXPAND_LEVEL) {
      const grown = expand(s, now);
      s = grown.state;
      actions.push(...grown.actions);
    }
  }

  if (s.status === 'matched' && s.share && s.deadlines.positionAt !== undefined && s.deadlines.positionAt <= now) {
    // Cleared until the send has reported back: one send at a time.
    s = { ...s, deadlines: { ...s.deadlines, positionAt: undefined } };
    actions.push({ type: 'sendPosition' });
  }

  for (const entry of s.outbox) {
    if (entry.expiresAt <= now) {
      const gone = giveUp(withEntryGone(s, entry.id), entry, hooks);
      s = gone.state;
      actions.push(...gone.actions);
    } else if (entry.nextAt !== null && entry.nextAt <= now) {
      const retry: OutboxEntry = { ...entry, attempts: entry.attempts + 1, nextAt: null };
      s = { ...s, outbox: s.outbox.map((e) => (e.id === entry.id ? retry : e)) };
      actions.push({ type: 'send', entry: retry });
    }
  }

  const own = hooks.tick(s, now);
  return { state: own.state, actions: [...actions, ...own.actions] };
}

// ─── after the match ───────────────────────────────────────────────────

/** The other side of the match: who, and what the messages about this match name. */
export function partnerOf(state: LiveState): { pubkey: string; requestId: string; offerId: string } | null {
  if (state.role === 'requester') {
    return state.attempt ? { pubkey: state.attempt.driver, requestId: state.dTag, offerId: state.attempt.offerId } : null;
  }
  return state.currentOffer ? { pubkey: state.currentOffer.pubkey, requestId: state.currentOffer.requestId, offerId: state.dTag } : null;
}

/** A message that could not be delivered after all. The one that ends a match stays visible as failed, with a retry. */
function giveUp(state: LiveState, entry: OutboxEntry, hooks: LiveHooks): LiveStep {
  if (entry.type === 'aborted' || entry.type === 'done') {
    return { state: { ...state, ending: { kind: entry.type === 'done' ? 'done' : 'abort', failed: true } }, actions: [{ type: 'syncStore' }] };
  }
  return hooks.gaveUp(state, entry);
}

/** The person ends the ride: the other side is told, and only when that is delivered the ride is over here. */
function onUserEnd(state: LiveState, kind: 'abort' | 'done', now: number): LiveStep {
  if (state.status !== 'matched') return none(state);
  if (state.ending && !state.ending.failed) return none(state);

  const partner = partnerOf(state);
  if (!partner) return none(state);

  const queued = queueMessage(
    { ...state, ending: { kind, failed: false } },
    { type: kind === 'done' ? 'done' : 'aborted', to: partner.pubkey, requestId: partner.requestId, offerId: partner.offerId },
    now,
  );
  return { state: queued.state, actions: [{ type: 'syncStore' }, queued.action] };
}

/**
 * The other side ends the match: a person cancelled it, or the ride is done.
 * Only a message that names this match and comes from the partner counts.
 */
export function onMatchEnd(state: LiveState, input: Extract<LiveInput, { type: 'dm' }>): LiveStep {
  const m = input.message;
  if (state.status !== 'matched') return none(state);

  const partner = partnerOf(state);
  if (!partner || input.sender !== partner.pubkey || m.requestId !== partner.requestId || m.offerId !== partner.offerId) return none(state);

  // A person's abort of the handshake that arrives after the match counts as a cancellation too.
  if (m.type === 'abort' && m.kind !== 'person') return none(state);
  if (m.type !== 'abort' && m.type !== 'aborted' && m.type !== 'done') return none(state);

  const reason: LiveEndReason = m.type === 'done' ? 'partner_done' : 'partner_aborted';
  const ended = endSession(state, 'ended', reason);
  return { state: ended.state, actions: [...ended.actions, { type: 'closeSubs' }] };
}

// ─── positions and quick replies ──────────────────────────────────────

const EMPTY_SHARE: ShareState = { pill: null, seenPillSeq: 0, partnerPill: null, partner: null, lastPartnerAt: 0 };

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

  const next = now + (input.ok ? LIVE_POSITION_INTERVAL_SECS : LIVE_OUTBOX_RETRY_SECS);
  // A send that is already due (a quick reply came in meanwhile) stays due.
  const at = state.deadlines.positionAt === undefined ? next : Math.min(state.deadlines.positionAt, next);

  let share = state.share;
  if (input.ok && input.pillSeq !== undefined && share.pill?.seq === input.pillSeq && share.pill.status === 'sending') {
    share = { ...share, pill: { ...share.pill, status: 'sent' } };
  }

  return { state: { ...state, share, deadlines: { ...state.deadlines, positionAt: at } }, actions: [{ type: 'syncStore' }] };
}

/** Everything the two machines handle in the same way. */
export function stepShared(state: LiveState, input: LiveInput, now: number, hooks: LiveHooks): LiveStep {
  switch (input.type) {
    case 'claimResult': {
      if (!input.ok) {
        // No claim at all: the search never started.
        if (input.purpose === 'start') return endSession(state, 'expired', 'connection_lost');
        // A renewal that failed is tried again; the search itself ends at its own deadline.
        if (state.status === 'searching') {
          return { state: { ...state, deadlines: { ...state.deadlines, heartbeatAt: now + LIVE_HEARTBEAT_RETRY_SECS } }, actions: [] };
        }
        return none(state);
      }

      const deadlines: Deadlines = { ...state.deadlines };
      if (state.status === 'searching') deadlines.heartbeatAt = heartbeatAt(input.expiresAt, now);

      if (input.purpose === 'start') {
        deadlines.expandAt = now + LIVE_EXPAND_EMPTY_INTERVAL_SECS;
        return {
          state: { ...state, expiresAt: input.expiresAt, expandEverySecs: LIVE_EXPAND_EMPTY_INTERVAL_SECS, deadlines },
          actions: [{ type: 'startDiscovery' }, { type: 'startDmListener' }],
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

      if (input.ok) {
        const gone = withEntryGone(state, entry.id);
        // The message that ends a match is out: now the match is over on this side too.
        if (entry.type === 'aborted' || entry.type === 'done') {
          return endSession(gone, 'ended', entry.type === 'done' ? 'self_done' : 'self_aborted');
        }
        return { state: gone, actions: [] };
      }

      if (entry.attempts >= entry.maxAttempts) return giveUp(withEntryGone(state, entry.id), entry, hooks);

      const waiting: OutboxEntry = { ...entry, nextAt: now + LIVE_OUTBOX_RETRY_SECS };
      return { state: { ...state, outbox: state.outbox.map((e) => (e.id === entry.id ? waiting : e)) }, actions: [] };
    }

    case 'userEnd':
      return onUserEnd(state, input.kind, now);

    case 'userPill':
      return onUserPill(state, input.id, now);

    case 'position':
      return onPosition(state, input, now);

    case 'positionResult':
      return onPositionResult(state, input, now);

    case 'dismiss':
      // A match is never closed silently: only what is over can be dismissed.
      if (state.status !== 'ended' && state.status !== 'expired' && state.status !== 'cancelled') return none(state);
      return { state, actions: [{ type: 'discard' }] };

    default:
      return none(state);
  }
}

/**
 * A session that was stored and is picked up again (after a reload, or in
 * another window): the deadlines are absolute, so the machine simply goes on.
 * What the reload interrupted is started again: the subscriptions, the claim
 * (renewed at once: it may have run out meanwhile), messages that were being
 * sent. Nothing ends because of the reload.
 */
export function restoreLive(state: LiveState, now: number): LiveStep {
  if (state.status === 'cancelled') return { state, actions: [{ type: 'discard' }] };
  if (state.status === 'expired' || state.status === 'ended') return { state, actions: [{ type: 'syncStore' }] };

  // A message that was on its way when the page went away is sent again.
  const outbox = state.outbox.map((e) => (e.nextAt === null ? { ...e, nextAt: now } : e));
  let s: LiveState = { ...state, outbox };
  const actions: LiveAction[] = [{ type: 'syncStore' }, { type: 'startDmListener' }];

  if (s.status === 'searching') {
    s = { ...s, deadlines: { ...s.deadlines, heartbeatAt: now } };
    actions.push({ type: 'startDiscovery' });
  } else if (s.status === 'matched') {
    s = startSharing(s, now);
  } else if (s.status === 'confirming') {
    // The rider's attempt goes on: `matched` is published again at once.
    s = { ...s, deadlines: { ...s.deadlines, matchRetryAt: now } };
    actions.push({ type: 'startDiscovery' });
  }
  return { state: s, actions };
}
