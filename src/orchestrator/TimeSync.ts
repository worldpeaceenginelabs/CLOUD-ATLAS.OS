/**
 * TimeSync.ts — The current time as three public time services agree on it,
 * independent of the device clock. The validation rules (SharedValidationRules.ts)
 * need a time that is right for everyone before they may blacklist anybody
 * for a time-window violation, and the publisher needs it to stamp
 * `created_at`. Both sides ask this module.
 *
 * HOW IT WORKS
 * All sources are asked at once. Each answer is turned into an offset to
 * the device clock (server time minus the middle of the request's start and
 * end, which cancels out the transit time if both ways take as long).
 * The time counts as synchronised if at least two answers lie within
 * MAX_SPREAD_MS of the median; the offset is then the median of those. One
 * wrong or unreachable service is therefore tolerated, two are not.
 *
 * Between syncs the offset is applied to the device clock. If the device
 * clock jumps (it is set, or the device slept and the monotonic clock
 * stood still) the offset is no longer valid and the time reads as not
 * synchronised until the next successful sync.
 *
 * NOT SYNCHRONISED means: `trustedNowSecs()` is null. The caller must then
 * not publish, and must not blacklist for a time-window violation.
 *
 * THE SOURCES
 * Free services without a key and without a service promise; they can
 * disappear (WorldTimeAPI did), so the list is plain configuration. The
 * response formats below are the ones documented/seen for each service and
 * were not checked against a live request; the parsers are tolerant, and
 * a service whose answer cannot be read simply does not count. Each must
 * allow cross-origin requests from the browser (CORS) — check that in the
 * browser console before relying on a service, and add each domain to
 * `connect-src` if the app sets a Content-Security-Policy.
 */

import type { RuleContext } from './SharedValidationRules';

export interface TimeSource {
  name: string;
  url: string;
  /** Reads the response text into unix milliseconds, or null if it cannot be read. */
  parse: (body: string) => number | null;
}

/** Answers further apart than this do not agree. */
export const TIME_SYNC_MAX_SPREAD_MS = 5000;
/** A source that has not answered after this long does not count. */
export const TIME_SYNC_TIMEOUT_MS = 5000;
/** A synchronised time is trusted for at most this long without a new sync. */
export const TIME_SYNC_MAX_AGE_MS = 6 * 3600 * 1000;
/** How often the running app syncs again. */
export const TIME_SYNC_INTERVAL_MS = 30 * 60 * 1000;
/** The device clock and the monotonic clock may drift apart this much before the offset is dropped. */
const CLOCK_JUMP_TOLERANCE_MS = 5000;

/** `2025-10-16T14:25:15.4342713` (UTC, maybe without a `Z`, maybe with 7 fraction digits) to unix ms. */
function parseUtcDateTime(text: string): number | null {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})?$/.exec(text.trim());
  if (!match) return null;

  const fraction = (match[2] ?? '').slice(0, 3).padEnd(3, '0');
  const zone = match[3] ?? 'Z';
  const ms = Date.parse(`${match[1]}.${fraction}${zone}`);

  return Number.isNaN(ms) ? null : ms;
}

function parseJson(body: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(body);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Cloudflare's trace endpoint: plain `key=value` lines, among them `ts=1760629515.434` (unix seconds). */
export function parseCloudflareTrace(body: string): number | null {
  const match = /^ts=(\d+(?:\.\d+)?)$/m.exec(body);
  if (!match) return null;

  const ms = Math.round(parseFloat(match[1]) * 1000);
  return Number.isFinite(ms) ? ms : null;
}

/** timeapi.io: JSON with the UTC time in `dateTime`. */
export function parseTimeApiIo(body: string): number | null {
  const json = parseJson(body);
  return json && typeof json.dateTime === 'string' ? parseUtcDateTime(json.dateTime) : null;
}

/** gettimeapi.dev: JSON with a unix `timestamp` (seconds), or an ISO time; both are tried. */
export function parseGetTimeApi(body: string): number | null {
  const json = parseJson(body);
  if (!json) return null;

  for (const key of ['timestamp', 'unixtime', 'epoch']) {
    const value = json[key];

    if (typeof value === 'number' && Number.isFinite(value)) {
      return value > 1e12 ? Math.round(value) : Math.round(value * 1000);
    }
  }

  for (const key of ['iso8601', 'datetime', 'dateTime', 'utc_datetime']) {
    const value = json[key];
    if (typeof value === 'string') {
      const ms = parseUtcDateTime(value);
      if (ms !== null) return ms;
    }
  }

  return null;
}

export const TIME_SOURCES: TimeSource[] = [
  { name: 'cloudflare', url: 'https://1.1.1.1/cdn-cgi/trace', parse: parseCloudflareTrace },
  { name: 'timeapi.io', url: 'https://www.timeapi.io/api/Time/current/zone?timeZone=UTC', parse: parseTimeApiIo },
  { name: 'gettimeapi.dev', url: 'https://gettimeapi.dev/v1/time?timezone=UTC', parse: parseGetTimeApi },
];

export interface TimeSyncDeps {
  fetch: typeof fetch;
  /** Device clock, unix ms. */
  dateNow: () => number;
  /** Monotonic clock, ms. */
  perfNow: () => number;
  sources: TimeSource[];
}

interface SyncState {
  offsetMs: number;
  syncedAtDate: number;
  syncedAtPerf: number;
}

function median(sorted: number[]): number {
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function createTimeSync(overrides: Partial<TimeSyncDeps> = {}) {
  const deps: TimeSyncDeps = {
    fetch: overrides.fetch ?? ((input, init) => fetch(input, init)),
    dateNow: overrides.dateNow ?? (() => Date.now()),
    perfNow: overrides.perfNow ?? (() => performance.now()),
    sources: overrides.sources ?? TIME_SOURCES,
  };

  let state: SyncState | null = null;

  /** The offset (server minus device, ms) one source reports, or null if it did not answer in a usable way. */
  async function askSource(source: TimeSource): Promise<number | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIME_SYNC_TIMEOUT_MS);

    try {
      const started = deps.dateNow();
      const response = await deps.fetch(source.url, { cache: 'no-store', signal: controller.signal });
      if (!response.ok) return null;

      const body = await response.text();
      const finished = deps.dateNow();
      if (finished - started > TIME_SYNC_TIMEOUT_MS) return null;

      const serverMs = source.parse(body);
      return serverMs === null ? null : serverMs - (started + finished) / 2;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Asks all sources; on agreement of at least two, stores the offset. Returns whether the time is synchronised afterwards. */
  async function sync(): Promise<boolean> {
    const replies = await Promise.all(deps.sources.map(askSource));
    const answers = replies.filter((v): v is number => v !== null).sort((a, b) => a - b);

    if (answers.length >= 2) {
      const middle = median(answers);
      const agreeing = answers.filter((v) => Math.abs(v - middle) <= TIME_SYNC_MAX_SPREAD_MS);

      if (agreeing.length >= 2) {
        state = {
          offsetMs: median(agreeing),
          syncedAtDate: deps.dateNow(),
          syncedAtPerf: deps.perfNow(),
        };
      }
    }

    const synchronised = trustedNowSecs() !== null;

    if (!synchronised) {
      // The usual cause is a service that is down or does not allow requests from this page (CORS).
      const silent = deps.sources.filter((_, i) => replies[i] === null).map((source) => source.name);
      console.warn(`[TimeSync] time not synchronised. No usable answer from: ${silent.join(', ') || 'none'}.`);
    }

    return synchronised;
  }

  /** The synchronised time in unix seconds, or null if the time is not synchronised. */
  function trustedNowSecs(): number | null {
    if (!state) return null;

    const sinceDate = deps.dateNow() - state.syncedAtDate;
    const sincePerf = deps.perfNow() - state.syncedAtPerf;

    if (Math.abs(sinceDate - sincePerf) > CLOCK_JUMP_TOLERANCE_MS || sincePerf > TIME_SYNC_MAX_AGE_MS) {
      state = null;
      return null;
    }

    return Math.floor((deps.dateNow() + state.offsetMs) / 1000);
  }

  /** What the validation rules need: the synchronised time if there is one, else the device clock, and which of the two it is. */
  function ruleContext(): RuleContext {
    const trusted = trustedNowSecs();

    return trusted !== null
      ? { nowSecs: trusted, timeTrusted: true }
      : { nowSecs: Math.floor(deps.dateNow() / 1000), timeTrusted: false };
  }

  /** Syncs now and then every TIME_SYNC_INTERVAL_MS (and early when the time was lost). Returns a function that stops it. */
  function start(): () => void {
    void sync();

    const timer = setInterval(() => void sync(), TIME_SYNC_INTERVAL_MS);
    const watch = setInterval(() => {
      if (trustedNowSecs() === null) void sync();
    }, 60_000);

    return () => {
      clearInterval(timer);
      clearInterval(watch);
    };
  }

  return { sync, trustedNowSecs, ruleContext, start, isSynchronised: () => trustedNowSecs() !== null };
}

/** The app-wide instance. */
export const timeSync = createTimeSync();
