/**
 * TimeSync.ts — The one place that knows what time it is.
 *
 * Everything in the app that needs the current time asks here: stamping
 * `created_at`, judging incoming events, blacklists, sweeps, remaining-time
 * displays. Nothing else reads the device clock for a time of day, and nothing
 * else keeps a copy of the time or runs a stopwatch of its own. (Timeouts are
 * plain timers and read no clock at all.) This module knows nothing about who
 * asks or why.
 *
 * `getNow()` returns the current UTC time in unix seconds, or `null` if no
 * validated time could be obtained. The caller must then not act (no
 * publishing, no searching, no deleting, no blacklisting). `cachedNow()` is
 * the same answer for code that cannot wait: it never fetches and is `null`
 * whenever the time would have to be fetched first.
 *
 * HOW IT WORKS
 * - A fetch asks all sources at once: three public time servers and the `Date`
 *   header of our own website. The device clock is the fifth source.
 * - The time is validated if a public time server and at least one other
 *   source are at most MAX_SPREAD_MS apart. The time taken over is that
 *   server's time; the website and the device clock only confirm. A fetch ends
 *   as soon as this holds.
 * - A validated time runs on our own clock (the monotonic one, so changing the
 *   device clock cannot move it) for TIME_SYNC_CACHE_MS (1 hour).
 * - Every read checks first whether that clock can still be trusted: the
 *   monotonic clock may stand still while the device sleeps, the device clock
 *   does not. If the two have measured different stretches of time since the
 *   fetch, the time is dropped and the next `getNow()` fetches again.
 * - Nothing is fetched on a schedule. Simultaneous requests share one fetch.
 *
 * THE SOURCES
 * Free services without a key and without a service promise; they can
 * disappear, so the list is plain configuration. A service whose answer cannot
 * be read simply does not count. Each must allow cross-origin requests from
 * the browser (CORS); add each domain to `connect-src` if the app sets a
 * Content-Security-Policy.
 */

import { diagLine } from '../live/liveDiag'; // DIAG

export interface TimeSource {
  name: string;
  url: string;
  /** `HEAD` for a source whose headers are all that is read. */
  method?: 'HEAD';
  /** Reads the response into unix milliseconds, or null if it cannot be read. */
  parse: (body: string, headers: Headers) => number | null;
}

/** Answers further apart than this do not agree. */
export const TIME_SYNC_MAX_SPREAD_MS = 5000;
/** A source that has not answered after this long does not count. */
export const TIME_SYNC_TIMEOUT_MS = 5000;
/** How long a validated time runs on our own clock before it is fetched again. */
export const TIME_SYNC_CACHE_MS = 60 * 60 * 1000;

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

/** The public time servers: one of them has to be among the sources that agree. */
export const TIME_SOURCES: TimeSource[] = [
  { name: 'cloudflare', url: 'https://1.1.1.1/cdn-cgi/trace', parse: parseCloudflareTrace },
  { name: 'timeapi.io', url: 'https://www.timeapi.io/api/Time/current/zone?timeZone=UTC', parse: parseTimeApiIo },
  { name: 'gettimeapi.dev', url: 'https://gettimeapi.dev/v1/time?timezone=UTC', parse: parseGetTimeApi },
];

/** The `Date` header our own website (CDN) answers with. It only confirms a time server. */
export function parseDateHeader(_body: string, headers: Headers): number | null {
  const ms = Date.parse(headers.get('date') ?? '');
  return Number.isNaN(ms) ? null : ms;
}

export const SITE_SOURCE: TimeSource = { name: 'website', url: '/', method: 'HEAD', parse: parseDateHeader };

export interface TimeSyncDeps {
  fetch: typeof fetch;
  /** Device clock, unix ms. Confirms a time server, and shows whether our own clock stood still. */
  dateNow: () => number;
  /** Monotonic clock, ms. Runs our own clock between fetches. */
  perfNow: () => number;
  sources: TimeSource[];
  site: TimeSource;
}

/**
 * Decides from the offsets (source minus device, ms) that have arrived so far:
 * the offset of the first time server that another server, the website or the
 * device clock (offset 0) confirms, or null if there is none.
 */
export function validateOffsets(servers: number[], site: number | null): number | null {
  const controls = site === null ? [0] : [0, site];
  const agrees = (a: number) => (b: number) => Math.abs(a - b) <= TIME_SYNC_MAX_SPREAD_MS;

  const confirmed = servers.find((offset, i) => controls.some(agrees(offset)) || servers.some((other, j) => i !== j && agrees(offset)(other)));
  return confirmed ?? null;
}

export function createTimeSync(overrides: Partial<TimeSyncDeps> = {}) {
  const deps: TimeSyncDeps = {
    fetch: overrides.fetch ?? ((input, init) => fetch(input, init)),
    dateNow: overrides.dateNow ?? (() => Date.now()),
    perfNow: overrides.perfNow ?? (() => performance.now()),
    sources: overrides.sources ?? TIME_SOURCES,
    site: overrides.site ?? SITE_SOURCE,
  };

  /** Our own clock: the validated server time at `anchorPerf`, and what the device clock said then. */
  let clock: { anchorMs: number; anchorPerf: number; anchorDate: number } | null = null;
  let inFlight: Promise<number | null> | null = null;

  /** The offset (source minus device, ms) one source reports, or null if it did not answer in a usable way. */
  async function askSource(source: TimeSource): Promise<number | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIME_SYNC_TIMEOUT_MS);

    try {
      const started = deps.dateNow();
      const response = await deps.fetch(source.url, { method: source.method, cache: 'no-store', signal: controller.signal });
      if (!response.ok) return null;

      const body = await response.text();
      const finished = deps.dateNow();
      if (finished - started > TIME_SYNC_TIMEOUT_MS) return null;

      const serverMs = source.parse(body, response.headers);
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
      const servers: number[] = [];
      let site: number | null = null;
      let pending = deps.sources.length + 1;
      let done = false;

      const answered = () => {
        pending--;
        if (done) return;

        const offset = validateOffsets(servers, site);

        if (offset !== null) {
          done = true;
          const anchorDate = deps.dateNow();
          clock = { anchorMs: anchorDate + offset, anchorPerf: deps.perfNow(), anchorDate };
          resolve(Math.floor(clock.anchorMs / 1000));
        } else if (pending === 0) {
          done = true;
          console.warn('[TimeSync] no validated time: no time server that another source confirms.');
          resolve(null);
        }
      };

      for (const source of deps.sources) {
        void askSource(source).then((offset) => {
          if (offset !== null) servers.push(offset);
          answered();
        });
      }

      void askSource(deps.site).then((offset) => {
        site = offset;
        answered();
      });
    });
  }

  /** The validated time from our own clock, or null if it has to be fetched first. */
  function cachedNow(): number | null {
    if (!clock) return null;

    const elapsed = deps.perfNow() - clock.anchorPerf;
    const onDevice = deps.dateNow() - clock.anchorDate;
    const slept = Math.abs(onDevice - elapsed) > TIME_SYNC_MAX_SPREAD_MS;

    if (slept || elapsed < 0 || elapsed >= TIME_SYNC_CACHE_MS) {
      if (slept) diagLine(`Zeit verworfen: Stoppuhr und Geräte-Uhr liegen ${Math.round((onDevice - elapsed) / 1000)} s auseinander`); // DIAG
      clock = null;
      return null;
    }

    return Math.floor((clock.anchorMs + elapsed) / 1000);
  }

  /** The validated current UTC time in unix seconds, or null if none could be obtained. */
  function getNow(): Promise<number | null> {
    const cached = cachedNow();
    if (cached !== null) return Promise.resolve(cached);

    if (!inFlight) {
      inFlight = fetchTime().finally(() => {
        inFlight = null;
      });
    }

    return inFlight;
  }

  return { getNow, cachedNow };
}

/** The app-wide instance. */
export const timeSync = createTimeSync();

/** What the rest of the app uses. */
export const getNow = (): Promise<number | null> => timeSync.getNow();
export const cachedNow = (): number | null => timeSync.cachedNow();
