/**
 * TimeSync.ts — The one place that knows what time it is.
 *
 * Everything in the app that needs the current time asks `getNow()`: stamping
 * `created_at`, judging incoming events, blacklists, sweeps, remaining-time
 * displays. Nothing else reads the device clock for a time of day. (Timeouts
 * are plain timers and read no clock at all.) This module knows nothing about
 * who asks or why.
 *
 * `getNow()` returns the current UTC time in unix seconds, or `null` if no
 * validated time could be obtained. The caller must then not act (no
 * publishing, no searching, no deleting, no blacklisting).
 *
 * HOW IT WORKS
 * - A validated time is kept as a small clock of our own that runs for
 *   TIME_SYNC_CACHE_MS (5 minutes, measured with the monotonic clock, so
 *   changing the device clock cannot move it). Requests within that time are
 *   answered from it.
 * - After that the clock is flushed. Nothing is fetched on a schedule; the
 *   next request fetches again. Simultaneous requests share one fetch.
 * - A fetch asks all sources at once. The time is validated if
 *     (a) two sources agree within MAX_SPREAD_MS (the device clock is then
 *         irrelevant), or
 *     (b) one source and the device clock are at most DEVICE_WITNESS_MS apart.
 *   The time taken over is always the SERVER time; the device clock is only a
 *   witness. A fetch ends as soon as one of the two holds.
 * - When the page comes back from the background the clock is flushed too,
 *   because the monotonic clock may have stood still while the device slept.
 *
 * THE SOURCES
 * Free services without a key and without a service promise; they can
 * disappear, so the list is plain configuration. The response formats below
 * are the ones documented/seen for each service and were not checked against
 * a live request; a service whose answer cannot be read simply does not
 * count. Each must allow cross-origin requests from the browser (CORS) —
 * check in the browser console, and add each domain to `connect-src` if the
 * app sets a Content-Security-Policy.
 */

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
/** One source counts if the device clock is at most this far from it. */
export const TIME_SYNC_DEVICE_WITNESS_MS = 2 * 60 * 1000;
/** How long a validated time runs on our own clock before it is flushed. */
export const TIME_SYNC_CACHE_MS = 5 * 60 * 1000;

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
  /** Device clock, unix ms. Only used as a witness while validating. */
  dateNow: () => number;
  /** Monotonic clock, ms. Runs our own clock between fetches. */
  perfNow: () => number;
  sources: TimeSource[];
}

function median(sorted: number[]): number {
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/**
 * Decides from the offsets (server minus device, ms) of the sources that
 * have answered so far. Returns the validated offset, or null if there is
 * none yet.
 */
export function validateOffsets(offsets: number[]): number | null {
  const sorted = [...offsets].sort((a, b) => a - b);

  // (a) two sources agree: the median of the largest agreeing group.
  let best: number[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const group = sorted.filter((v) => v >= sorted[i] && v - sorted[i] <= TIME_SYNC_MAX_SPREAD_MS);
    if (group.length > best.length) best = group;
  }
  if (best.length >= 2) return median(best);

  // (b) one source that the device clock vouches for.
  const witnessed = sorted.filter((v) => Math.abs(v) <= TIME_SYNC_DEVICE_WITNESS_MS);
  if (witnessed.length > 0) return witnessed.reduce((a, b) => (Math.abs(a) <= Math.abs(b) ? a : b));

  return null;
}

export function createTimeSync(overrides: Partial<TimeSyncDeps> = {}) {
  const deps: TimeSyncDeps = {
    fetch: overrides.fetch ?? ((input, init) => fetch(input, init)),
    dateNow: overrides.dateNow ?? (() => Date.now()),
    perfNow: overrides.perfNow ?? (() => performance.now()),
    sources: overrides.sources ?? TIME_SOURCES,
  };

  /** Our own clock: the validated server time at `anchorPerf`. */
  let clock: { anchorMs: number; anchorPerf: number } | null = null;
  let inFlight: Promise<number | null> | null = null;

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

  /** Asks all sources at once; resolves as soon as the answers so far validate, else when all have answered. */
  function fetchTime(): Promise<number | null> {
    return new Promise((resolve) => {
      const offsets: number[] = [];
      let pending = deps.sources.length;
      let done = false;

      const finish = (offset: number | null) => {
        if (done) return;
        done = true;

        if (offset === null) {
          console.warn('[TimeSync] no validated time. Sources unreachable, in disagreement, or not matching the device clock.');
          resolve(null);
          return;
        }

        clock = { anchorMs: deps.dateNow() + offset, anchorPerf: deps.perfNow() };
        resolve(Math.floor(clock.anchorMs / 1000));
      };

      if (pending === 0) return finish(null);

      for (const source of deps.sources) {
        void askSource(source).then((offset) => {
          pending--;
          if (offset !== null) offsets.push(offset);
          if (done) return;

          const validated = validateOffsets(offsets);
          if (validated !== null) finish(validated);
          else if (pending === 0) finish(null);
        });
      }
    });
  }

  /** The validated current UTC time in unix seconds, or null if none could be obtained. */
  function getNow(): Promise<number | null> {
    if (clock) {
      const elapsed = deps.perfNow() - clock.anchorPerf;

      if (elapsed >= 0 && elapsed < TIME_SYNC_CACHE_MS) {
        return Promise.resolve(Math.floor((clock.anchorMs + elapsed) / 1000));
      }

      clock = null;
    }

    if (!inFlight) {
      inFlight = fetchTime().finally(() => {
        inFlight = null;
      });
    }

    return inFlight;
  }

  /** Flushes our clock; the next getNow() fetches again. */
  function flush(): void {
    clock = null;
  }

  return { getNow, flush };
}

/** The app-wide instance. */
export const timeSync = createTimeSync();

/** The one function the rest of the app uses. */
export const getNow = (): Promise<number | null> => timeSync.getNow();

// The monotonic clock may stand still while the device sleeps: after a stay in the background the clock is not trusted.
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') timeSync.flush();
  });
}
