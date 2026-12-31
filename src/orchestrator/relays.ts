/**
 * relays.ts — The relay list at work: it keeps what has happened to each relay (errors, relay events that are due),
 * and it is the one way to save something to the relays, to ask them and to take a new relay in. The rules are in
 * relayList.ts, the connections in nostr.ts.
 *
 * The list the app starts with is update/relays.json. On the device (store `relays`) is only what differs from it.
 */

import startList from '../../update/relays.json';
import { buildFilter, REQUEST_TIMEOUT_MS, type NostrClient, type NostrEvent, type NostrFilter, type RelayAnswer, type RelayLine } from '../nostr';
import { getDb, STORE_RELAYS, type RelayRecord } from './appDb';
import { getNow, cachedNow } from './TimeSync';
import { RELAY_EVENT_TTL_SECS, RELAY_KIND } from './SharedValidationRules';
import type { IngestItem, IngestResult } from './ReceiveVerifyApply';
import {
  RELAY_SEND_SPREAD_SECS,
  SECTIONS,
  HALVES,
  RELAY_PATIENCE_MS,
  RELAY_RETRY_PAUSE_MS,
  carriers,
  isPaused,
  isRemoved,
  mainDomainOf,
  matchRelaysOf,
  placeOf,
  randomSection,
  relayUrlOf,
  sectionOrder,
  sectionRelays,
  struck,
  witnessesOf,
  type Relay,
  type RelayPlace,
} from './relayList';

const START = new Map<string, RelayPlace>(
  (startList as Array<Array<string | number>>).map(([url, section, half]) => [url as string, { section: section as number, half: half as number }]),
);

/** One relay as the profile shows it. */
export interface RelayEntry {
  url: string;
  strikes: number;
  /** It delivered invalid data and is not used for now. */
  blocked: boolean;
}

/** What became of a new relay. `write`, `read`, `search`: the step of the test it failed. */
export type RelayAdd = 'added' | 'known' | 'invalid' | 'time' | 'unreachable' | 'write' | 'read' | 'search';

/** What one relay gave a job; `answered` false: it is tried again, and looked at (see doubt). */
export interface JobResult<T> {
  answered: boolean;
  value: T;
}

export interface Asked<T> {
  values: T[];
  /** Every relay of one section has answered. */
  complete: boolean;
  /** At least one relay has answered. */
  reached: boolean;
}

export interface AskOptions {
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
  /** The time limit of this question: after it, the next section is asked as well. */
  timeoutMs?: number;
}

/** Resolves after `ms`, or at once when `signal` ends the waiting. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });
}

export interface RelaysHost {
  client: NostrClient;
  ingest(items: IngestItem[]): Promise<IngestResult[]>;
  /** Relays that delivered invalid data (the pipeline keeps the blocks). */
  blocked(): string[];
  onList(list: RelayEntry[]): void;
}

export type RelaysApi = ReturnType<typeof createRelays>;

export function createRelays(host: RelaysHost) {
  const { client } = host;

  const relays = new Map<string, Relay>(
    [...START].map(([url, place]) => [url, { url, ...place, strikes: 0, errorAt: 0, sendAt: null }]),
  );

  const all = () => [...relays.values()];
  const usable = (relay: Relay) => !isRemoved(relay) && !isPaused(relay, cachedNow() ?? 0) && !host.blocked().includes(relay.url);

  // ─── The list ──────────────────────────────────────────────────────

  let listScheduled = false;

  /** The list changed: told once per burst of changes. */
  function changed(): void {
    if (listScheduled) return;
    listScheduled = true;
    queueMicrotask(() => {
      listScheduled = false;
      const blocked = host.blocked();
      host.onList(
        all()
          .filter((r) => !isRemoved(r))
          .map((r) => ({ url: r.url, strikes: r.strikes, blocked: blocked.includes(r.url) })),
      );
    });
  }

  let writes: Promise<void> = Promise.resolve();

  function write(job: (db: Awaited<ReturnType<typeof getDb>>) => Promise<unknown>): void {
    writes = writes.then(async () => void (await job(await getDb()))).catch((err) => console.warn('[relays] Not saved:', err));
  }

  /** The one place where a relay changes. */
  function put(relay: Relay): void {
    const start = START.has(relay.url);

    // Removed and not of the start list: forgotten.
    if (!start && isRemoved(relay)) {
      relays.delete(relay.url);
      write((db) => db.delete(STORE_RELAYS, relay.url));
    } else {
      relays.set(relay.url, relay);
      const { url, strikes, errorAt, sendAt } = relay;
      if (start && strikes === 0 && sendAt === null) write((db) => db.delete(STORE_RELAYS, url));
      else write((db) => db.set<RelayRecord>(STORE_RELAYS, { url, strikes, errorAt, sendAt }));
    }

    changed();
  }

  let loading: Promise<void> | null = null;

  function load(): Promise<void> {
    loading ??= (async () => {
      try {
        const db = await getDb();
        for (const record of await db.getAll<RelayRecord>(STORE_RELAYS)) {
          relays.set(record.url, { ...(START.get(record.url) ?? (await placeOf(record.url))), ...record });
        }
      } catch (err) {
        console.warn('[relays] The stored list could not be loaded:', err);
      }
      changed();
    })();
    return loading;
  }

  // ─── Errors and successes ──────────────────────────────────────────

  function succeeded(url: string): void {
    const relay = relays.get(url);
    if (relay && relay.strikes > 0) put({ ...relay, strikes: 0, errorAt: 0 });
  }

  /** One more error of this relay: it said no, or it is the one that does not answer. */
  function strike(url: string): void {
    const now = cachedNow();
    const relay = relays.get(url);
    if (now === null || !relay || isRemoved(relay)) return;
    const next = struck(relay, now);
    if (next !== relay) put({ ...next, sendAt: null });
  }

  /** Silent relays that are being looked at. */
  const doubted = new Set<string>();
  const stopping = new AbortController();

  async function answers(url: string): Promise<boolean> {
    const use = await client.use(url, async (line) => (await line.request({ kinds: [RELAY_KIND], limit: 1 })).complete, stopping.signal);
    return use.state === 'used' && use.value;
  }

  /**
   * A relay said nothing. It may be the relay, or this device's connection: it is tried again for a while, then it
   * and relays of other sections are asked at once. It counts as an error only if one of the others answers and it
   * does not. Nobody waits for this.
   */
  async function doubt(url: string): Promise<void> {
    if (doubted.has(url) || stopping.signal.aborted) return;
    doubted.add(url);

    let over = false;
    const patience = setTimeout(() => (over = true), RELAY_PATIENCE_MS);

    try {
      while (!over) {
        await pause(RELAY_RETRY_PAUSE_MS, stopping.signal);
        if (stopping.signal.aborted) return;
        if (await answers(url)) return succeeded(url);
      }

      const [own, ...others] = await Promise.all([url, ...witnessesOf(all(), url, usable, Math.random)].map(answers));
      if (own) succeeded(url);
      else if (others.some(Boolean)) strike(url);
    } finally {
      clearTimeout(patience);
      doubted.delete(url);
    }
  }

  // ─── Asking ────────────────────────────────────────────────────────

  /** A section to use, picked at random. */
  const section = () => randomSection(all(), usable, Math.random());

  /** The usable relays of one section. */
  const ofSection = (s: number) => sectionRelays(all(), s, usable);

  /**
   * Puts one question to the relays: `job` runs on every relay of a section, at most as many at a time as nostr.ts
   * connects. It is done once one section has answered completely. While one has not, after the time limit the next
   * section is asked as well, and the earlier ones are still waited for; as long as no relay at all has answered,
   * only the first one is tried again. After RELAY_PATIENCE_MS it ends with what has arrived.
   */
  function ask<T>(job: (line: RelayLine) => Promise<JobResult<T>>, options: AskOptions = {}): Promise<Asked<T>> {
    const order = sectionOrder(all(), usable, section());

    return new Promise((resolve) => {
      const stop = new AbortController();
      const values: T[] = [];
      let sections = 0;
      let total = 0;
      let done = 0;
      let complete = false;
      let reached = false;
      let nextSection: ReturnType<typeof setTimeout> | undefined;
      let patience: ReturnType<typeof setTimeout> | undefined;
      /** Relays that were asked and have not answered yet. */
      const silent = new Set<string>();

      const finish = () => {
        if (stop.signal.aborted) return;
        stop.abort();
        clearTimeout(nextSection);
        clearTimeout(patience);
        options.signal?.removeEventListener('abort', finish);
        resolve({ values, complete, reached });
      };

      async function askRelay(url: string, missing: Set<string>): Promise<void> {
        while (!stop.signal.aborted) {
          const use = await client.use(
            url,
            (line) => {
              silent.add(url);
              return job(line);
            },
            stop.signal,
          );
          if (use.state === 'aborted') return;
          silent.delete(url);

          if (use.state === 'used') {
            values.push(use.value.value);
            if (use.value.answered) {
              reached = true;
              succeeded(url);
              missing.delete(url);
              options.onProgress?.(++done, total);
              if (!missing.size) {
                complete = true;
                finish();
              }
              return;
            }
            if (use.refused) {
              strike(url);
              return;
            }
          }

          void doubt(url);
          await pause(RELAY_RETRY_PAUSE_MS, stop.signal);
        }
      }

      function askNext(): void {
        if ((reached || sections === 0) && sections < order.length) {
          // Silent after the time limit while others answer: looked at, also if the question ends before its own limit.
          for (const url of silent) void doubt(url);
          const urls = ofSection(order[sections++]);
          const missing = new Set(urls);
          total += urls.length;
          options.onProgress?.(done, total);
          for (const url of urls) void askRelay(url, missing);
        }
        nextSection = setTimeout(askNext, options.timeoutMs ?? REQUEST_TIMEOUT_MS);
      }

      if (!order.length || options.signal?.aborted) {
        resolve({ values, complete, reached });
        return;
      }

      options.signal?.addEventListener('abort', finish);
      patience = setTimeout(finish, RELAY_PATIENCE_MS);
      askNext();
    });
  }

  /** One filter; what comes back goes through the pipeline, relay by relay. */
  function askOne(filter: NostrFilter, options: AskOptions = {}): Promise<Asked<IngestResult[]>> {
    return ask(async (line) => {
      const answer = await line.request(filter, options.timeoutMs);
      const results = await host.ingest(answer.events.map((raw) => ({ raw, relay: line.url, source: 'query' as const })));
      return { answered: answer.complete, value: results };
    }, options);
  }

  // ─── Saving ────────────────────────────────────────────────────────

  /**
   * Saves an entry: one relay of each half of every section, a failed one replaced by the next of its section.
   * Saved once every section has given an OK; resolves then with one relay that did, to read it back from. Null:
   * a section did not give one. `onAccept` hears of every relay that gives an OK, also after the resolve.
   */
  async function publish(event: NostrEvent, onAccept?: (url: string) => void): Promise<string | null> {
    const dTag = event.tags.find((t) => t[0] === 'd')?.[1] ?? '';
    const ranked = await carriers(all(), event.pubkey, dTag, usable);

    return new Promise((resolve) => {
      const stop = new AbortController();
      const taken = new Set<string>();
      const done = new Set<number>();
      let accepted: string | null = null;
      let firstFailures = 0;

      /** The next relay for a place: of its half, then of the other half of its section. */
      const next = (s: number, half: number) => {
        const url = [...ranked[s][half], ...ranked[s][HALVES - 1 - half]].find((u) => !taken.has(u));
        if (url) taken.add(url);
        return url;
      };

      const places: Array<{ s: number; half: number; url: string }> = [];
      for (let s = 0; s < SECTIONS; s++) {
        for (let half = 0; half < HALVES; half++) {
          const url = next(s, half);
          if (url) places.push({ s, half, url });
        }
      }

      async function fill({ s, half, url }: { s: number; half: number; url: string }) {
        let first = true;

        for (let at: string | undefined = url; at; at = next(s, half)) {
          const use = await client.use(at, async (line) => line.send(event), stop.signal);
          if (use.state === 'aborted') return;

          if (use.state === 'used' && use.value) {
            accepted ??= at;
            succeeded(at);
            onAccept?.(at);
            done.add(s);
            if (done.size === SECTIONS) resolve(accepted);
            return;
          }

          if (use.state === 'used' && use.refused) strike(at);
          else void doubt(at);
          // The whole first round without one OK: given up at once.
          if (first && ++firstFailures === places.length) {
            stop.abort();
            return;
          }
          first = false;
        }
      }

      void Promise.all(places.map(fill)).then(() => resolve(null));
    });
  }

  /** Sends to exactly these relays; true with the first OK. `onAccept` hears of every relay that gives one. */
  function send(urls: string[], event: NostrEvent, onAccept?: (url: string) => void): Promise<boolean> {
    return new Promise((resolve) => {
      void Promise.all(
        urls.map(async (url) => {
          const use = await client.use(url, async (line) => ({ sent: await line.send(event) }));
          if (use.state === 'aborted') return;
          if (use.state === 'used' && use.value.sent) {
            succeeded(url);
            onAccept?.(url);
            resolve(true);
          } else if (use.state === 'used' && use.refused) strike(url);
          else void doubt(url);
        }),
      ).then(() => resolve(false));
    });
  }

  /** The relays that take an entry first: kept connected while a ride renews its claim. */
  async function firstCarriers(author: string, dTag: string): Promise<string[]> {
    const ranked = await carriers(all(), author, dTag, usable);
    return ranked.flatMap((halves) => halves.flatMap((urls) => urls.slice(0, 1)));
  }

  /** The relays of a new match, out of the connected ones. */
  const matchRelays = () => matchRelaysOf(client.getConnectedRelayUrls(), Math.random);

  // ─── New relays ────────────────────────────────────────────────────

  function relayEvent(url: string, now: number): NostrEvent {
    return client.signReplaceable({
      dTag: url,
      kind: RELAY_KIND,
      tags: [['expiration', String(now + RELAY_EVENT_TTL_SECS)]],
      content: '',
      createdAt: now,
    });
  }

  /** The test of a new relay: its own relay event is written to it, read back and searched for. */
  async function probe(url: string): Promise<Exclude<RelayAdd, 'added' | 'known' | 'invalid'> | null> {
    const now = await getNow();
    if (now === null) return 'time';

    const event = relayEvent(url, now);
    const holds = (answer: RelayAnswer) => answer.events.some((e) => (e as { id?: unknown })?.id === event.id);

    const use = await client.use(url, async (line) => {
      if (!(await line.send(event))) return 'write' as const;
      if (!holds(await line.request({ ids: [event.id] }))) return 'read' as const;
      const found = await line.request(buildFilter({ kinds: [RELAY_KIND], authors: [client.pubkey], tags: { d: [url] } }));
      return holds(found) ? null : ('search' as const);
    });

    return use.state === 'used' ? use.value : 'unreachable';
  }

  /** Takes a relay in (entered by hand or named by a relay event), after testing it. One relay per main domain. */
  async function add(input: string): Promise<RelayAdd> {
    const url = relayUrlOf(input);
    if (!url) return 'invalid';

    await load();

    const domain = mainDomainOf(url);
    const holder = () => all().find((r) => mainDomainOf(r.url) === domain);
    // Only the very address that was removed comes back.
    const taken = () => {
      const relay = holder();
      return !!relay && (relay.url !== url || !isRemoved(relay));
    };
    if (taken()) return 'known';

    const problem = await probe(url);
    if (problem) return problem;

    const place = START.get(url) ?? (await placeOf(url));
    if (taken()) return 'known';

    put({ url, ...place, strikes: 0, errorAt: 0, sendAt: null });
    return 'added';
  }

  // ─── Relay events ──────────────────────────────────────────────────

  let sendTimer: ReturnType<typeof setTimeout> | undefined;
  let sending = false;
  let stopped = false;

  const rollSendAt = (now: number) => now + Math.floor(Math.random() * RELAY_SEND_SPREAD_SECS);
  /** Relays whose relay event is due at some time. */
  const waiting = () => all().filter((r) => r.sendAt !== null && r.strikes === 0 && usable(r));

  /** Asks one section for relay events; `urls`: what they name. */
  async function fetchRelayEvents(filter: NostrFilter): Promise<{ urls: Set<string>; complete: boolean }> {
    const asked = await askOne(filter);
    const urls = new Set<string>();
    for (const result of asked.values.flat()) if (result.status === 'relay') urls.add(result.url);
    return { urls, complete: asked.complete };
  }

  function armSendTimer(): void {
    clearTimeout(sendTimer);
    const now = cachedNow();
    const due = waiting().map((r) => r.sendAt!);
    if (stopped || now === null || !due.length) return;
    sendTimer = setTimeout(() => void sendDue(), Math.max(1, Math.min(...due) - now) * 1000);
  }

  /** One relay event that is due: sent only if it is still missing. */
  async function sendDue(): Promise<void> {
    if (sending || stopped) return;
    sending = true;

    try {
      const now = await getNow();
      const due = now === null ? undefined : waiting().find((r) => r.sendAt! <= now);
      if (now === null || !due) return;

      const found = await fetchRelayEvents(buildFilter({ kinds: [RELAY_KIND], tags: { d: [due.url] } }));
      const done = found.urls.has(due.url) || (found.complete && (await publish(relayEvent(due.url, now))) !== null);

      const relay = relays.get(due.url);
      if (relay) put({ ...relay, sendAt: done ? null : rollSendAt(now) });
    } finally {
      sending = false;
      armSendTimer();
    }
  }

  /**
   * At app start: fetches the relay events, takes in the relays they name, and notes which relays are missing there.
   * A time that was due while the app was closed is kept and so comes right away.
   */
  async function syncRelayEvents(): Promise<void> {
    await load();

    const found = await fetchRelayEvents(buildFilter({ kinds: [RELAY_KIND] }));
    const now = await getNow();
    if (stopped || now === null) return;

    if (found.complete) {
      for (const relay of all()) {
        if (relay.strikes > 0 || !usable(relay)) continue;
        if (found.urls.has(relay.url)) {
          if (relay.sendAt !== null) put({ ...relay, sendAt: null });
        } else if (relay.sendAt === null) put({ ...relay, sendAt: rollSendAt(now) });
      }
    }

    for (const url of found.urls) {
      if (stopped) return;
      await add(url);
    }

    armSendTimer();
  }

  function stop(): void {
    stopped = true;
    stopping.abort();
    clearTimeout(sendTimer);
  }

  return {
    load,
    usable: () => all().filter(usable).map((r) => r.url),
    section,
    ofSection,
    ask,
    publish,
    send,
    firstCarriers,
    matchRelays,
    /** A connection that is kept could not be made again. */
    down: (url: string) => void doubt(url),
    /** The blocks of the pipeline changed. */
    blocksChanged: changed,
    add,
    syncRelayEvents,
    stop,
  };
}
