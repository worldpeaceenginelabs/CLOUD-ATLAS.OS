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

import type { LiveRecord } from './appStore';
import { cells3x3, cells5x5, cellsInParent } from './geohash';
import { LIVE_MESSAGES, type LiveMessageType } from './SharedValidationRules';

export const LIVE_HEARTBEAT_LEAD_SECS = 20;
export const LIVE_EXPAND_EMPTY_INTERVAL_SECS = 15;
export const LIVE_EXPAND_NOMATCH_INTERVAL_SECS = 20;
export const LIVE_MAX_EXPAND_LEVEL = 3;
export const LIVE_G6_PRECISION = 6;
/** Pause between two tries to send one message. */
export const LIVE_OUTBOX_RETRY_SECS = 5;
/** Tries per message. 1 = the message is sent once and, if that fails, given up. */
export const LIVE_OUTBOX_MAX_ATTEMPTS = 1;

export type LiveStatus = 'searching' | 'matched' | 'expired' | 'cancelled';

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
  deadlines: Deadlines;
  outbox: OutboxEntry[];
  outboxSeq: number;
}

export interface RiderState extends LiveBase {
  role: 'requester';
}

export interface DriverState extends LiveBase {
  role: 'provider';
  candidateQueue: LiveCandidate[];
  currentOffer: LiveCandidate | null;
  awaitingConfirmation: boolean;
}

export type LiveState = RiderState | DriverState;

export type ClaimPurpose = 'start' | 'heartbeat' | 'confirm';

export type LiveInput =
  | { type: 'claimResult'; purpose: ClaimPurpose; ok: boolean; expiresAt: number }
  /** Time has passed: the machine looks at its deadlines. */
  | { type: 'tick' }
  /** A tick was due, but there is no validated time. */
  | { type: 'clockLost' }
  | { type: 'counterpartClaim'; pubkey: string; requestId: string | undefined; content: string }
  | { type: 'dmAccept'; sender: string; messageType: unknown; requestId: unknown }
  | { type: 'userAccept' }
  | { type: 'userReject' }
  | { type: 'sendResult'; id: string; ok: boolean }
  | { type: 'cancel' }
  | { type: 'dismiss' };

export type LiveAction =
  | { type: 'syncStore' }
  /** The executor builds body and tags from the CURRENT state after its own await (claimBody / claimTags). */
  | { type: 'publishClaim'; purpose: ClaimPurpose }
  | { type: 'startDiscovery' }
  | { type: 'startDmListener' }
  | { type: 'updateDiscovery'; counterTag: string; cells: string[] }
  | { type: 'closeSubs' }
  /** Send this outbox entry and report back with `sendResult`. */
  | { type: 'send'; entry: OutboxEntry }
  | { type: 'finishWorkflow' }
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

export function claimBody(s: LiveState): string {
  return JSON.stringify({
    ...s.content,
    status: s.status,
    winnerPubkey: s.peerPubkey ?? null,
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
  };
}

/** The earliest point in time at which the machine wants to be woken up, or null if it wants nothing. */
export function nextDeadline(s: LiveState): number | null {
  const times: number[] = [];
  for (const t of [s.deadlines.heartbeatAt, s.deadlines.expandAt, s.deadlines.graceAt]) {
    if (t !== undefined) times.push(t);
  }
  for (const e of s.outbox) {
    times.push(e.expiresAt);
    if (e.nextAt !== null) times.push(e.nextAt);
  }
  return times.length === 0 ? null : Math.min(...times);
}

// ─── building blocks for the machines ──────────────────────────────────

export const none = (state: LiveState): LiveStep => ({ state, actions: [] });

export function heartbeatAt(expiresAt: number, now: number): number {
  return Math.max(now + 1, expiresAt - LIVE_HEARTBEAT_LEAD_SECS);
}

/** Ends the session with a final status. */
export function endSession(state: LiveState, finalStatus: 'matched' | 'expired' | 'cancelled'): LiveStep {
  const common = { status: finalStatus, deadlines: {}, outbox: [] };
  const next: LiveState =
    state.role === 'provider'
      ? {
          ...state,
          ...common,
          candidateQueue: [],
          awaitingConfirmation: false,
          // On a won match the current offer IS the matched ride and stays.
          currentOffer: finalStatus === 'matched' ? state.currentOffer : null,
        }
      : { ...state, ...common };

  return { state: next, actions: [{ type: 'closeSubs' }, { type: 'finishWorkflow' }] };
}

/** Puts a message into the outbox and sends it for the first time. */
export function queueMessage(
  state: LiveState,
  message: { type: LiveMessageType; to: string; requestId: string },
  now: number,
): { state: LiveState; action: LiveAction } {
  const entry: OutboxEntry = {
    id: `m${state.outboxSeq}`,
    ...message,
    attempts: 1,
    maxAttempts: LIVE_OUTBOX_MAX_ATTEMPTS,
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
    if (s.expandLevel < LIVE_MAX_EXPAND_LEVEL) s = { ...s, deadlines: { ...s.deadlines, expandAt: now + LIVE_EXPAND_NOMATCH_INTERVAL_SECS } };
  }
  return s;
}

function expand(state: LiveState, now: number): LiveStep {
  const level = (state.expandLevel + 1) as 1 | 2 | 3;
  const cells =
    level === 1 ? cells3x3(state.geohash) : level === 2 ? cells5x5(state.geohash) : cellsInParent(state.geohash);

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

/** What a machine does when a message could not be delivered after all. */
export interface LiveHooks {
  gaveUp(state: LiveState, entry: OutboxEntry): LiveStep;
}

function withEntryGone(state: LiveState, id: string): LiveState {
  return { ...state, outbox: state.outbox.filter((e) => e.id !== id) };
}

function onTick(state: LiveState, now: number, hooks: LiveHooks): LiveStep {
  let s = state;
  const actions: LiveAction[] = [];

  if (s.status === 'searching') {
    const d = s.deadlines;

    if (d.graceAt !== undefined && d.graceAt <= now) return endSession(s, 'expired');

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

  for (const entry of s.outbox) {
    if (entry.expiresAt <= now) {
      const gone = hooks.gaveUp(withEntryGone(s, entry.id), entry);
      s = gone.state;
      actions.push(...gone.actions);
    } else if (entry.nextAt !== null && entry.nextAt <= now) {
      const retry: OutboxEntry = { ...entry, attempts: entry.attempts + 1, nextAt: null };
      s = { ...s, outbox: s.outbox.map((e) => (e.id === entry.id ? retry : e)) };
      actions.push({ type: 'send', entry: retry });
    }
  }

  return { state: s, actions };
}

/** Everything the two machines handle in the same way. */
export function stepShared(state: LiveState, input: LiveInput, now: number, hooks: LiveHooks): LiveStep {
  switch (input.type) {
    case 'claimResult': {
      if (input.purpose === 'confirm') return { state, actions: [{ type: 'finishWorkflow' }] };

      // heutiges Verhalten: a failed heartbeat ends the session as expired, even if it was matched meanwhile.
      if (!input.ok) return endSession(state, 'expired');

      const deadlines: Deadlines = { ...state.deadlines };
      if (state.status === 'searching') deadlines.heartbeatAt = heartbeatAt(input.expiresAt, now);

      if (input.purpose === 'start') {
        deadlines.expandAt = now + LIVE_EXPAND_EMPTY_INTERVAL_SECS;
        return {
          state: { ...state, expiresAt: input.expiresAt, expandEverySecs: LIVE_EXPAND_EMPTY_INTERVAL_SECS, deadlines },
          actions: [{ type: 'startDiscovery' }],
        };
      }
      return { state: { ...state, expiresAt: input.expiresAt, deadlines }, actions: [] };
    }

    case 'tick':
      return onTick(state, now, hooks);

    case 'clockLost':
      // heutiges Verhalten, wird in Schritt 2 geändert: without time the next heartbeat fails and the search ends.
      return state.status === 'searching' ? endSession(state, 'expired') : none(state);

    case 'sendResult': {
      const entry = state.outbox.find((e) => e.id === input.id);
      if (!entry) return none(state);

      if (input.ok) return { state: withEntryGone(state, entry.id), actions: [] };

      if (entry.attempts >= entry.maxAttempts) return hooks.gaveUp(withEntryGone(state, entry.id), entry);

      const waiting: OutboxEntry = { ...entry, nextAt: now + LIVE_OUTBOX_RETRY_SECS };
      return { state: { ...state, outbox: state.outbox.map((e) => (e.id === entry.id ? waiting : e)) }, actions: [] };
    }

    case 'cancel':
      return { state, actions: [{ type: 'closeSubs' }, { type: 'discard' }] };

    case 'dismiss':
      if (state.status === 'searching') return none(state);
      return { state, actions: [{ type: 'discard' }] };

    default:
      return none(state);
  }
}
