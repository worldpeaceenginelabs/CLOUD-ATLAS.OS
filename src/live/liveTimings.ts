// Every time of the LIVE flow, in one place. Nothing else in LIVE names a number of seconds of its own.
// This file imports nothing, so everyone (validator, machines, runtime, map) can import it.
//
// …_SECS are seconds, …_MS milliseconds.
// "Protocol" means: both sides and the validator rely on the value; changing it changes which events are valid.

// ─── Lifetimes of events (protocol) ─────────────────────────────────

/** A claim (request or offer) disappears this long after it was sent, unless it is renewed. */
export const LIVE_TTL_SECS = 30;
/** The whole handshake has this long, counted from the accept. A claim that says `matched` may live until the end of it. */
export const LIVE_HANDSHAKE_SECS = 60;
/** A position event disappears this long after it was sent: one lost update does not make the partner vanish. */
export const LIVE_POSITION_TTL_SECS = 120;
/** Lifetime of what ends a match (cancel, done, a handshake that failed). Nothing in LIVE lives longer. */
export const LIVE_END_TTL_SECS = 30 * 60;

// ─── Searching ──────────────────────────────────────────────────────

/** How far back claims are asked for. */
export const LIVE_LOOKBACK_SECS = 60;
/** The claim is renewed this long before it ends. */
export const LIVE_HEARTBEAT_LEAD_SECS = 10;
/** A failed renewal (and a missing time check) is tried again after this pause. */
export const LIVE_HEARTBEAT_RETRY_SECS = 2;
/** The ride's card says that the connection is lost once no relay has been connected for this long. */
export const LIVE_OFFLINE_NOTICE_SECS = 5;
/** Nobody seen at all: the search area grows after this long. */
export const LIVE_EXPAND_EMPTY_INTERVAL_SECS = 15;
/** Somebody seen, but no match: the search area grows after this long. */
export const LIVE_EXPAND_NOMATCH_INTERVAL_SECS = 20;
/** After the own position moved into another cell, the old search area is watched this much longer. */
export const LIVE_OLD_CELL_SECS = 30;

// ─── Handshake ──────────────────────────────────────────────────────

/** A driver's accept that could not be sent (no time, no relays, request not heard of) is given up this long after the tap. */
export const LIVE_ACCEPT_WAIT_SECS = 30;
/** A new ride waits this long for enough relays. */
export const LIVE_RELAY_WAIT_SECS = 5;
/** Pause before a failed publish of a `matched` claim is tried again. */
export const LIVE_MATCH_RETRY_SECS = 2;
/**
 * During the handshake: nothing from the partner for this long, and it has failed. A side that is there sends a claim
 * at least every LIVE_TTL_SECS - LIVE_HEARTBEAT_LEAD_SECS (the driver renews his, the rider his search until he answers).
 */
export const LIVE_PARTNER_SILENCE_SECS = 30;

/**
 * The waiting times of the handshake. A development tool may shorten them for
 * a test (setLiveTimings); the app never does.
 */
export const liveTimings = {
  /** The whole handshake, counted from the accept. */
  handshakeSecs: LIVE_HANDSHAKE_SECS,
  silenceSecs: LIVE_PARTNER_SILENCE_SECS,
  acceptWaitSecs: LIVE_ACCEPT_WAIT_SECS,
  relayWaitSecs: LIVE_RELAY_WAIT_SECS,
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
/** The vibration for a new request and a match: once long, twice short (vibrate, pause, vibrate, pause, vibrate). */
export const LIVE_VIBRATION_MS = [600, 150, 150, 150, 150];
