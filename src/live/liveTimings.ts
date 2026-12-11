// Every time of the LIVE flow, in one place. Nothing else in LIVE names a number of seconds of its own.
// This file imports nothing, so everyone (validator, machines, runtime, map) can import it.
//
// …_SECS are seconds, …_MS milliseconds.
// "Protocol" means: both sides and the validator rely on the value; changing it changes which events are valid.

// ─── Lifetimes of events (protocol) ─────────────────────────────────

/** A claim (request or offer) disappears this long after it was sent, unless it is renewed. */
export const LIVE_TTL_SECS = 30;
/** Lifetime of an accept and of a rejection; older claims and messages are not asked for either. */
export const LIVE_DM_TTL_SECS = 60;
/** The whole handshake has this long, counted from the accept. A claim that says `matched` may live until the end of it. */
export const LIVE_HANDSHAKE_SECS = 60;
/** A position event disappears this long after it was sent: one lost update does not make the partner vanish. */
export const LIVE_POSITION_TTL_SECS = 120;
/** Lifetime of what ends a match or breaks a handshake. Nothing in LIVE lives longer. */
export const LIVE_END_TTL_SECS = 30 * 60;

// ─── Searching ──────────────────────────────────────────────────────

/** The claim is renewed this long before it ends. */
export const LIVE_HEARTBEAT_LEAD_SECS = 10;
/** A failed renewal (and a missing time check) is tried again after this pause. */
export const LIVE_HEARTBEAT_RETRY_SECS = 2;
/** Nobody seen at all: the search area grows after this long. */
export const LIVE_EXPAND_EMPTY_INTERVAL_SECS = 15;
/** Somebody seen, but no match: the search area grows after this long. */
export const LIVE_EXPAND_NOMATCH_INTERVAL_SECS = 20;
/** After the own position moved into another cell, the old search area is watched this much longer. */
export const LIVE_OLD_CELL_SECS = 30;

// ─── Handshake ──────────────────────────────────────────────────────

/** Pause before a failed publish of a `matched` claim is tried again. */
export const LIVE_MATCH_RETRY_SECS = 2;
/** The rider waits this long for the answer when he looks up an offer he does not know yet (the query itself). */
export const LIVE_OFFER_QUERY_TIMEOUT_MS = 5_000;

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

// ─── While matched ──────────────────────────────────────────────────

/** The position is shared this often. */
export const LIVE_POSITION_INTERVAL_SECS = 20;
/** Pause before a position that did not get through is sent again. */
export const LIVE_POSITION_RETRY_SECS = 5;
/** The partner's marker on the map is drawn faded once his position is older than this. */
export const LIVE_PARTNER_STALE_SECS = 60;

// ─── After the end ──────────────────────────────────────────────────

/** Pause between two tries while the partner could not be told yet. */
export const LIVE_ORDER_RETRY_MS = 10_000;

// ─── The app itself ─────────────────────────────────────────────────

/** The shortest the one timer ever sleeps: a timer that fires a hair early must not spin. */
export const LIVE_TIMER_MIN_MS = 250;
/** How often the time behind "40 s ago" is refreshed. */
export const LIVE_CLOCK_REFRESH_MS = 5_000;
/** Reading the device position: how long the GPS may take, when we give up, and how old a fix may be. */
export const LIVE_GPS_TIMEOUT_MS = 4_000;
export const LIVE_GPS_GIVE_UP_MS = 5_000;
export const LIVE_GPS_MAX_AGE_MS = 10_000;
