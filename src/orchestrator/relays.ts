/**
 * relays.ts — The relay list at work: it keeps what has happened to each relay (errors, relay events that are due),
 * and it is the one way to save something to the relays, to ask them and to take a new relay in. The rules are in
 * relayList.ts, the connections in nostr.ts.
 *
 * The list the app starts with is update/relays.json. On the device (store `relays`) is only what differs from it.
 */

import startList from '../../update/relays.json';
import { buildFilter, type NostrClient, type NostrEvent, type NostrFilter, type RelayAnswer, type RelayLine } from '../nostr';
import { getDb, STORE_RELAYS, type RelayRecord } from './appDb';
import { getNow, cachedNow } from './TimeSync';
import { RELAY_EVENT_TTL_SECS, RELAY_KIND } from './SharedValidationRules';
import type { IngestItem, IngestResult } from './ReceiveVerifyApply';
import {
  RELAY_SEND_SPREAD_SECS,
  SECTIONS,
  HALVES,
  carriers,
  isPaused,
  isRemoved,
  mainDomainOf,
  matchRelaysOf,
  placeOf,
  randomSection,
  relayUrlOf,
  sectionRelays,
  struck,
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

/** What one relay gave a job; `answered` false counts as this relay's failure. */
export interface JobResult<T> {
  answered: boolean;
  value: T;
}

export interface Asked<T> {
  values: T[];
  /** Every relay asked has answered. */
  complete: boolean;
  /** At least one relay has answered. */
  reached: boolean;
}

export interface AskOptions {
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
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

  /** Errors count only if another relay can be reached: otherwise it is the device that is cut off. */
  function failed(urls: string[], reached: boolean): void {
    const now = cachedNow();
    if (now === null || !urls.length) return;
    if (!reached && !client.getConnectedRelayUrls().some((url) => !urls.includes(url))) return;

    for (const url of urls) {
      const relay = relays.get(url);
      if (!relay || isRemoved(relay)) continue;
      const next = struck(relay, now);
      if (next !== relay) put({ ...next, sendAt: null });
    }
  }

  // ─── Asking ────────────────────────────────────────────────────────

  /** A section to ask, picked at random. */
  const section = () => randomSection(all(), usable, Math.random());

  /** Everything that is asked at once: the usable relays of one section. */
  const ofSection = (s: number) => sectionRelays(all(), s, usable);

  /** Runs one job on each of these relays, at most as many at a time as nostr.ts connects. */
  async function ask<T>(urls: string[], job: (line: RelayLine) => Promise<JobResult<T>>, options: AskOptions = {}): Promise<Asked<T>> {
    const values: T[] = [];
    const errors: string[] = [];
    let answered = 0;
    let done = 0;

    options.onProgress?.(0, urls.length);

    await Promise.all(
      urls.map(async (url) => {
        const use = await client.use(url, job, options.signal);
        if (use.state === 'aborted') return;

        if (use.state === 'used') {
          values.push(use.value.value);
          if (use.value.answered) {
            answered++;
            succeeded(url);
          } else if (!use.lost) errors.push(url);
        } else errors.push(url);

        options.onProgress?.(++done, urls.length);
      }),
    );

    if (!options.signal?.aborted) failed(errors, answered > 0);

    return { values, complete: urls.length > 0 && answered === urls.length, reached: answered > 0 };
  }

  /** One filter to these relays; what comes back goes through the pipeline, relay by relay. */
  function askOne(urls: string[], filter: NostrFilter, options: AskOptions = {}): Promise<Asked<IngestResult[]>> {
    return ask(
      urls,
      async (line) => {
        const answer = await line.request(filter);
        const results = await host.ingest(answer.events.map((raw) => ({ raw, relay: line.url, source: 'query' as const })));
        return { answered: answer.complete, value: results };
      },
      options,
    );
  }

  // ─── Saving ────────────────────────────────────────────────────────

  /**
   * Saves an entry: one relay of each half of every section, a failed one replaced by the next of its section.
   * Saved once every section has given an OK; resolves then with one relay that did, to read it back from. Null:
   * a section did not give one.
   */
  async function publish(event: NostrEvent): Promise<string | null> {
    const dTag = event.tags.find((t) => t[0] === 'd')?.[1] ?? '';
    const ranked = await carriers(all(), event.pubkey, dTag, usable);

    return new Promise((resolve) => {
      const stop = new AbortController();
      const taken = new Set<string>();
      const done = new Set<number>();
      const errors: string[] = [];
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
            done.add(s);
            if (done.size === SECTIONS) resolve(accepted);
            return;
          }

          if (use.state === 'unreachable' || !use.lost) errors.push(at);
          // The whole first round without one OK: given up at once.
          if (first && ++firstFailures === places.length) {
            stop.abort();
            return;
          }
          first = false;
        }
      }

      void Promise.all(places.map(fill)).then(() => {
        failed(errors, accepted !== null);
        resolve(null);
      });
    });
  }

  /** Sends to exactly these relays (the ones of a match); true with the first OK. */
  function send(urls: string[], event: NostrEvent): Promise<boolean> {
    return new Promise((resolve) => {
      const errors: string[] = [];
      let ok = false;

      void Promise.all(
        urls.map(async (url) => {
          const use = await client.use(url, async (line) => ({ sent: await line.send(event) }));
          if (use.state === 'aborted') return;
          if (use.state === 'used' && use.value.sent) {
            ok = true;
            succeeded(url);
            resolve(true);
          } else if (use.state === 'unreachable' || !use.lost) errors.push(url);
        }),
      ).then(() => {
        failed(errors, ok);
        resolve(false);
      });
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
    const asked = await askOne(ofSection(section()), filter);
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
    down: (url: string) => failed([url], false),
    /** The blocks of the pipeline changed. */
    blocksChanged: changed,
    add,
    syncRelayEvents,
    stop,
  };
}
