// DIAG: the diagnosis of the app as it runs on real devices: relay connections, what is on the device, the
// blacklist, the outbox and a log that stays across restarts, a test of what the relays do with our events, and a
// world map of where the app is used. The window (LiveDiag.svelte) opens with a code and its "Save" writes all of
// it to a text file. Lines marked DIAG elsewhere report into it; the app keeps nothing for it. What the diagnosis
// has to remember is in a database of its own, what it wants from the relays it asks for itself.
//
// Connections are counted from the app start on, for everything that goes through the client.
import { writable, get } from 'svelte/store';
import type { Readable } from 'svelte/store';
import { version as WEB_VERSION } from '../../package.json';
import { IdbDatabase, type IdbSchema } from '../idb';
import {
  buildFilter,
  generateKeypair,
  MAX_OPEN_RELAYS,
  NostrClient,
  PUBLISH_CONFIRM_TIMEOUT_MS,
  type NostrEvent,
  type NostrFilter,
  type RelayLine,
  type RelayLink,
} from '../nostr';
import {
  BEACON_D_TAG,
  BEACON_GEOHASH_PRECISION,
  BEACON_KIND,
  BEACON_TTL_SECS,
  LISTING_KIND,
  LIVE_KIND,
  MAX_CONTENT_CHARS,
  MISSION_KIND,
  POSITION_KIND,
  RELAY_KIND,
} from '../orchestrator/SharedValidationRules';
import { decode, encode } from '../orchestrator/geohash';
import {
  getDb,
  STORE_BLACKLIST,
  STORE_LISTINGS,
  STORE_MISSIONS,
  STORE_RELAY_BLOCKS,
  STORE_RELAYS,
  type BlacklistRecord,
  type RelayBlockRecord,
  type RelayRecord,
} from '../orchestrator/appDb';
import { isPaused, isRemoved, type Relay } from '../orchestrator/relayList';
import type { RelaysApi } from '../orchestrator/relays';
import type { IngestItem, IngestResult } from '../orchestrator/ReceiveVerifyApply';
import { runRelayPages, type RelayPageQuery } from '../orchestrator/pagedQuery';
import type { AppState, ListingRecord, MissionRecord } from '../orchestrator/appStore';
import { shell } from '../shared/shell';
import { loadLiveOrders, type StoredOrder } from './liveSessionStore';

export const LOG_MAX_LINES = 1000;
/** How many of the newest blocks keep their reason and the event that caused them. */
export const BLOCK_NOTES_MAX = 1000;
/** The reason the pipeline gives for a block the person made. */
const BLOCKED_BY_USER = 'blocked by the user';
/** The part of the app an event of this kind belongs to. */
const AREA_OF_KIND: Record<number, BlockArea> = {
  [LIVE_KIND]: 'Live',
  [POSITION_KIND]: 'Live',
  [LISTING_KIND]: 'Listings',
  [MISSION_KIND]: 'Missions',
  [RELAY_KIND]: 'Relay events',
};
/** The query limits of the app for one page and one answer. */
const QUERY_TIMEOUT_MS = 15_000;
const PAGE_LIMIT = 100;
/** How often the outbox is looked at, to know since when an entry waits. */
const OUTBOX_LOOK_MS = 5_000;
/** How long a request may wait for its EOSE; an event waits as long for its OK as a publish does. */
const EOSE_LIMIT_MS = 15_000;

/** One line of the diagnosis log. */
export interface LogRecord {
  seq: number;
  /** Validated time in unix seconds, or null as long as there was none. */
  time: number | null;
  text: string;
  /** How often the same line came in a row. */
  count: number;
}

/** What the diagnosis remembers of a block: the reason, and for a block by the app the event, complete as it arrived. */
export interface BlockNote {
  pubkey: string;
  /** When it was noted, validated time. */
  at: number;
  reason: string;
  event?: unknown;
  /** What the rule was broken in, where the event itself carries it encrypted (LIVE positions and accepts). */
  decrypted?: string;
}

/** The part of the app a blocked author comes from. */
export type BlockArea = 'Live' | 'Listings' | 'Missions' | 'Relay events';

/** Where the person blocked an author: a ride, or a listing or mission window. */
export interface AreaNote {
  pubkey: string;
  area: BlockArea;
}

/** Since when a ride message or block of the outbox has been there. */
export interface OutboxNote {
  id: string;
  since: number | null;
}

const DIAG_DB: IdbSchema = {
  name: 'cloud-atlas-diagnosis',
  version: 2,
  stores: [
    { name: 'log', keyPath: 'seq' },
    { name: 'blocks', keyPath: 'pubkey' },
    { name: 'areas', keyPath: 'pubkey' },
    { name: 'outbox', keyPath: 'id' },
  ],
};

let diagDbPromise: Promise<IdbDatabase> | null = null;

function diagDb(): Promise<IdbDatabase> {
  diagDbPromise ??= IdbDatabase.open(DIAG_DB).catch((err) => {
    diagDbPromise = null;
    throw err;
  });
  return diagDbPromise;
}

export interface RelayDiag {
  connected: boolean;
  /** Requests and events that were answered, and the time that took altogether. */
  answers: number;
  answerMs: number;
  events: number;
  ok: number;
  rejected: number;
  /** The last thing that went wrong, or that the relay complained about (OK false, CLOSED, NOTICE, AUTH). */
  problem: string;
}

export interface DiagState {
  relays: Record<string, RelayDiag>;
  /** The most relays that were connected at the same time. */
  peak: number;
  failed: number;
  lost: number;
  unanswered: number;
  /** The connection test is running. */
  testing: boolean;
  lines: LogRecord[];
  /** The drivers or riders seen in the current or last ride search; null before the first one. */
  seen: Seen | null;
  /** The event test of all relays: how far it is, and what each relay did. Null before the first one. */
  eventTest: { total: number; results: RelayTest[] } | null;
  /** What the swarm map knows beyond the device's database. */
  swarm: Swarm;
  /** The last "Relay events" query. */
  relayEvents: RelayEvents;
}

export interface RelayEvents {
  asking: boolean;
  /** Per address: how many authors have a relay event for it. Null before the first answer. */
  found: Record<string, number> | null;
  /** What was wrong with the last query; empty if nothing was. */
  note: string;
}

export interface Swarm {
  /** Geohashes of the LIVE claims received since the app was started. */
  live: string[];
  /** Beacons by author: the newest one. */
  beacons: Record<string, Beacon>;
  scanning: boolean;
  /** What became of the last "Swarm-Scan". */
  note: string;
}

export interface Beacon {
  geohash: string;
  createdAt: number;
}

export interface Seen {
  /** The own side of that search: a requester (rider) sees drivers, a provider (driver) sees riders. */
  role: 'requester' | 'provider';
  keys: string[];
}

// The window is off until the code is typed, and the code turns it off again. Only the last
// keys are held, in memory: nothing of what is typed is stored or sent.
const CODE = '1234';
export const diagShown = writable(false);
let keys = '';

/** A key pressed outside of an input field. */
export function diagKey(key: string): void {
  if (key.length !== 1) return;
  keys = (keys + key).slice(-CODE.length);
  if (keys !== CODE) return;
  keys = '';
  diagShown.update((shown) => !shown);
}

/** What an input field holds after typing: phone keyboards do not report their keys. */
export function diagTyped(value: string): void {
  if (value.endsWith(CODE)) diagShown.update((shown) => !shown);
}

export function diagClose(): void {
  diagShown.set(false);
}

export const liveDiag = writable<DiagState>({
  relays: {}, peak: 0, failed: 0, lost: 0, unanswered: 0, testing: false, lines: [], seen: null,
  eventTest: null, swarm: { live: [], beacons: {}, scanning: false, note: '' },
  relayEvents: { asking: false, found: null, note: '' },
});

/** The validated time in unix seconds, or null: the device clock is not read here. */
let readTime: () => number | null = () => null;
let ownKey: () => string | null = () => null;

/** What was sent to a relay and is not answered yet. */
const waiting = new Map<string, { sentAt: number; timer: ReturnType<typeof setTimeout> }>();

const short = (url: string) => url.replace(/^wss?:\/\//, '').replace(/\/$/, '');
const blank = (): RelayDiag => ({ connected: false, answers: 0, answerMs: 0, events: 0, ok: 0, rejected: 0, problem: '' });

/** The one way to change what is counted. */
function count(change: (s: DiagState) => void): void {
  liveDiag.update((s) => {
    change(s);
    return s;
  });
}

const relay = (s: DiagState, url: string): RelayDiag => (s.relays[short(url)] ??= blank());

/** The app's own tools, which the diagnosis uses as they are. */
export interface DiagApp {
  /** Every relay of the list. */
  relays(): string[];
  /** The own position, or null. */
  position(): { lat: number; lon: number } | null;
  /** The relay management, once it is there. */
  network(): Pick<RelaysApi, 'ask'> | null;
  /** The receive path: every event is checked there. */
  ingest(items: IngestItem[]): Promise<IngestResult[]>;
  /** One relay's answer to one page of a query, run through the receive path. */
  page(line: RelayLine, timeoutMs: number, unanswered: () => void): RelayPageQuery;
  /** The validated time, checked anew if needed. */
  now(): Promise<number | null>;
}

let appSide: DiagApp | null = null;
let decryptOwn: (pubkey: string, content: string) => string = () => {
  throw new Error('no key');
};
let outboxLook: ReturnType<typeof setInterval> | undefined;

/** Before the client connects: from here on everything it does is counted. */
export function diagAttach(client: NostrClient, time: () => number | null, app: DiagApp): void {
  appSide = app;
  readTime = time;
  ownKey = () => client.pubkey;
  decryptOwn = (pubkey, content) => client.decrypt(pubkey, content);
  client.onLink = diagLink;
  client.onSend = diagSend;
  client.onFrame = diagFrame;
  clearInterval(outboxLook);
  outboxLook = setInterval(() => void noteOutbox(), OUTBOX_LOOK_MS);
}

export function diagLine(text: string): void {
  // Written once the caller is done: TimeSync writes a line from inside `cachedNow()`, so asking
  // for the time right away would call it again from within itself, without end.
  queueMicrotask(() => {
    const time = readTime();
    count((s) => (s.lines = addLogLine(s.lines, time, text)));
    saveLog();
  });
}

/** A relay comes back again and again: this line is counted wherever it stands, not only when it was the last one. */
const CONNECTED = 'Connected: ';

/**
 * Takes a line in. The same thing as the last line (every heartbeat, every relay) is counted, not repeated; so is a
 * "Connected" line that is already there, which moves to the end with its new time.
 */
function appendLine(lines: LogRecord[], line: Omit<LogRecord, 'seq'>): LogRecord[] {
  const last = lines[lines.length - 1];
  const same = line.text.startsWith(CONNECTED) ? lines.find((l) => l.text === line.text) : last?.text === line.text ? last : undefined;
  const count = (same?.count ?? 0) + line.count;

  if (same && same === last) return [...lines.slice(0, -1), { ...same, time: line.time, count }];

  const rest = same ? lines.filter((l) => l !== same) : lines;
  return [...rest, { seq: (last?.seq ?? 0) + 1, time: line.time, text: line.text, count }].slice(-LOG_MAX_LINES);
}

export function addLogLine(lines: LogRecord[], time: number | null, text: string): LogRecord[] {
  return appendLine(lines, { time, text, count: 1 });
}

/** The lines written before the stored ones were read go after them. */
export function joinLog(stored: LogRecord[], fresh: LogRecord[]): LogRecord[] {
  return fresh.reduce(appendLine, stored).slice(-LOG_MAX_LINES);
}

let logWrites: Promise<void> = Promise.resolve();
let logLoaded = false;
/** Every line before this one is in the database. */
let savedSeq = 0;

/** The log stays on the device. A failed write is not reported: the report would be the next line to write. */
function saveLog(): void {
  if (typeof indexedDB === 'undefined') return;

  logWrites = logWrites
    .then(async () => {
      const db = await diagDb();

      if (!logLoaded) {
        const stored = await db.getAll<LogRecord>('log');
        count((s) => (s.lines = joinLog(stored, s.lines)));
        savedSeq = stored[stored.length - 1]?.seq ?? 0;
        logLoaded = true;
      }

      const { lines } = get(liveDiag);
      const last = lines[lines.length - 1];
      if (!last) return;

      await db.runTransaction('log', 'readwrite', (tx) => {
        const store = tx.objectStore('log');
        // The last saved line is written again: it may have been counted up since.
        for (const line of lines) if (line.seq >= savedSeq) store.put(line);

        // What is no longer among the lines goes: the oldest ones, and a line that has moved to the end.
        const kept = new Set(lines.map((line) => line.seq));
        const keys = store.getAllKeys();
        keys.onsuccess = () => {
          for (const key of keys.result) if (!kept.has(key as number)) store.delete(key);
        };
      });
      savedSeq = last.seq;
    })
    .catch(() => {});
}

// ─── What goes into the log by itself ──────────────────────────────────

const describe = (value: unknown): string => {
  if (value instanceof Error) return `${value.name}: ${value.message}${value.stack ? `\n${value.stack}` : ''}`;
  if (typeof value === 'string') return value;
  return JSON.stringify(value) ?? String(value);
};

/** Before the app is built: crashes, rejected promises and everything the app warns about. */
export function diagWatch(): void {
  for (const level of ['warn', 'error'] as const) {
    const original = console[level].bind(console);

    console[level] = (...args: unknown[]) => {
      original(...args);
      diagLine(`${level}: ${args.map(describe).join(' ')}`);
    };
  }

  window.addEventListener('error', (e) =>
    diagLine(`Crash: ${e.message} at ${e.filename}:${e.lineno}:${e.colno}${e.error ? `\n${describe(e.error)}` : ''}`),
  );
  window.addEventListener('unhandledrejection', (e) => diagLine(`Unhandled rejection: ${describe(e.reason)}`));
  diagLine('App started');
}

/**
 * What the person is told (errors, toasts, the course of a ride) goes into the log as it appears. And where he
 * blocks an author from is noted: a window's request names its kind, a ride names the partner it blocked.
 */
export function diagFollow(app: Readable<AppState>): () => void {
  const last: Record<string, string> = {};

  const note = (name: string, value: string | null | undefined) => {
    if ((value ?? '') === (last[name] ?? '')) return;
    last[name] = value ?? '';
    if (value) diagLine(`${name}: ${value}`);
  };

  let blockedPartner: string | undefined;

  return app.subscribe((s) => {
    for (const request of s.requests) {
      if (request.type === 'block' && request.everything) {
        keepArea(request.target.author, request.target.kind === 'listing' ? 'Listings' : 'Missions');
      }
    }

    const partner = s.live?.partnerBlocked ? s.live.peerPubkey : undefined;
    if (partner && partner !== blockedPartner) keepArea(partner, 'Live');
    blockedPartner = partner;

    note('Error shown', s.lastError);
    note('Toast shown', s.toast);
    note('Ride did not start', s.liveStart && !s.liveStart.busy ? s.liveStart.text : null);
    note('Ride', s.live?.status);
    note('Ride notice', s.live?.notice);
    note('Ride ended because', s.live?.endReason);
  });
}

type SeenEvent = { kind?: unknown; pubkey?: unknown; content?: unknown };

/** The event as an object, also where it arrived as text. */
function eventOf(raw: unknown): SeenEvent | null {
  if (typeof raw !== 'string') return raw as SeenEvent | null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** What an event carries encrypted, read with the own key; undefined if it is not for us or not encrypted. */
function decryptedOf(event: SeenEvent): string | undefined {
  try {
    const content = event.kind === POSITION_KIND ? event.content : event.kind === LIVE_KIND ? JSON.parse(String(event.content)).accept : undefined;
    return typeof content === 'string' ? decryptOwn(String(event.pubkey), content) : undefined;
  } catch {
    return undefined;
  }
}

let noteWrites: Promise<void> = Promise.resolve();

/** Keeps one block note; notes of blocks the app no longer holds go, and all but the newest ones. */
function keepBlockNote(note: BlockNote): void {
  if (typeof indexedDB === 'undefined') return;

  noteWrites = noteWrites
    .then(async () => {
      const db = await diagDb();
      await db.set<BlockNote>('blocks', note);

      const blocked = new Set(await (await getDb()).getAllKeys(STORE_BLACKLIST));
      const notes = (await db.getAll<BlockNote>('blocks')).sort((a, b) => b.at - a.at);
      let kept = 0;

      for (const held of notes) {
        if (blocked.has(held.pubkey) && ++kept <= BLOCK_NOTES_MAX) continue;
        await db.delete('blocks', held.pubkey);
        await db.delete('areas', held.pubkey);
      }
    })
    .catch(() => {});
}

/** Written as soon as the person taps: the block itself can follow later. */
function keepArea(pubkey: string, area: BlockArea): void {
  if (typeof indexedDB === 'undefined') return;

  noteWrites = noteWrites
    .then(async () => {
      await (await diagDb()).set<AreaNote>('areas', { pubkey, area });
    })
    .catch(() => {});
}

/** The app has blocked a pubkey. */
export function diagBlocked(info: { pubkey: string; reason: string }): void {
  diagLine(`Blocked ${info.pubkey}: ${info.reason}`);
  keepBlockNote({ pubkey: info.pubkey, at: readTime() ?? 0, reason: info.reason });
}

/** An event that was not taken in, as it arrived. `ride`: what a ride receives is written into the log by liveRuntime.ts. */
export function diagDiscarded(
  item: { raw: unknown; relay?: string },
  result: { status: string; reason?: string; blacklisted?: { pubkey: string; reason: string } },
  ride = false,
): void {
  const event = eventOf(item.raw);
  const block = result.blacklisted;

  if (block) {
    keepBlockNote({ pubkey: block.pubkey, at: readTime() ?? 0, reason: block.reason, event, decrypted: event ? decryptedOf(event) : undefined });
  }

  if (ride) return;

  diagLine(
    `Discarded event kind ${event?.kind ?? '?'} from ${event?.pubkey ?? '?'}${item.relay ? ` via ${short(item.relay)}` : ''}: ${result.reason ?? result.status}`,
  );
}

/** Notes since when each ride message and block of the outbox has been there; deletions carry their own time. */
async function noteOutbox(): Promise<void> {
  if (typeof indexedDB === 'undefined') return;

  try {
    const orders = (await loadLiveOrders()).filter((o) => o.kind !== 'delete' && o.kind !== 'rollback');
    const db = await diagDb();
    const held = await db.getAll<OutboxNote>('outbox');
    const known = new Set(held.map((n) => n.id));
    const present = new Set(orders.map((o) => o.id));

    for (const order of orders) if (!known.has(order.id)) await db.set<OutboxNote>('outbox', { id: order.id, since: readTime() });
    for (const note of held) if (!present.has(note.id)) await db.delete('outbox', note.id);
  } catch {
    // Looked at again in a few seconds.
  }
}

/** A ride search begins: the count of the other side starts again. */
export function diagSearch(role: Seen['role']): void {
  count((s) => (s.seen = { role, keys: [] }));
}

/** A driver or rider of the running search; a ride picked up after a reload starts the count here. */
export function diagCounterpart(role: Seen['role'], pubkey: string): void {
  count((s) => {
    if (s.seen?.role !== role) s.seen = { role, keys: [] };
    if (!s.seen.keys.includes(pubkey)) s.seen.keys.push(pubkey);
  });
}

/** Whatever this relay still owed an answer to is not waited for any more. */
function forget(url: string): void {
  for (const [key, request] of waiting) {
    if (!key.startsWith(`${url} `)) continue;
    clearTimeout(request.timer);
    waiting.delete(key);
  }
}

function diagLink(url: string, link: RelayLink): void {
  if (link !== 'open') forget(url);

  count((s) => {
    const r = relay(s, url);
    r.connected = link === 'open';

    if (link === 'open') s.peak = Math.max(s.peak, Object.values(s.relays).filter((x) => x.connected).length);
    else if (link === 'failed') {
      s.failed += 1;
      r.problem = 'connection failed';
    } else if (link === 'lost') {
      s.lost += 1;
      r.problem = 'connection lost';
    }
  });

  if (link === 'open') diagLine(`Connected: ${short(url)}`);
  else if (link === 'failed') diagLine(`Connection failed: ${short(url)}`);
  else if (link === 'lost') diagLine(`Connection lost: ${short(url)}`);
}

/** Starts to wait for the answer to one request or event of one relay. */
function expect(url: string, key: string, limitMs: number, missing: string): void {
  clearTimeout(waiting.get(key)?.timer);

  const timer = setTimeout(() => {
    waiting.delete(key);
    count((s) => {
      s.unanswered += 1;
      relay(s, url).problem = missing;
    });
  }, limitMs);

  waiting.set(key, { sentAt: performance.now(), timer });
}

/** The answer is there: its time counts. */
function answered(url: string, key: string): void {
  const request = waiting.get(key);
  if (!request) return;
  clearTimeout(request.timer);
  waiting.delete(key);

  count((s) => {
    const r = relay(s, url);
    r.answers += 1;
    r.answerMs += performance.now() - request.sentAt;
  });
}

/** Every message sent to a relay (hook in nostr.ts). */
function diagSend(url: string, message: unknown[]): void {
  const [type, a] = message;

  if (type === 'REQ') expect(url, `${url} REQ ${a}`, EOSE_LIMIT_MS, 'no answer to a query');
  else if (type === 'EVENT') expect(url, `${url} EVENT ${(a as { id: string }).id}`, PUBLISH_CONFIRM_TIMEOUT_MS, 'no OK for an event');
  else if (type === 'CLOSE') {
    const key = `${url} REQ ${a}`;
    clearTimeout(waiting.get(key)?.timer);
    waiting.delete(key);
  }
}

/** Every message a relay sends (hook in nostr.ts). */
function diagFrame(url: string, data: unknown[]): void {
  const [type, a, b, c] = data;

  if (type === 'EOSE' || type === 'CLOSED') answered(url, `${url} REQ ${a}`);
  else if (type === 'OK') answered(url, `${url} EVENT ${a}`);

  count((s) => {
    const r = relay(s, url);
    if (type === 'EVENT') r.events += 1;
    else if (type === 'OK') {
      if (b === true) r.ok += 1;
      else {
        r.rejected += 1;
        r.problem = `rejected: ${String(c)}`;
      }
    } else if (type === 'CLOSED') r.problem = `subscription closed: ${String(b)}`;
    else if (type === 'NOTICE') r.problem = `notice: ${String(a)}`;
    else if (type === 'AUTH') r.problem = 'asks to sign in (AUTH)';
  });
}

// ─── What the window shows and the file holds ──────────────────────────

export interface DiagHead {
  web: string;
  /** Android, Windows or Web. */
  platform: string;
  /** Version of the app around the page; null in a browser. */
  app: string | null;
  /** Number of the update that runs, as the app knows it; null in a browser. */
  update: number | null;
  device: string;
  /** The validated time, or null if there is none. */
  time: number | null;
  pubkey: string | null;
  /** Every relay of the list. */
  relays: string[];
}

/** What is stored on the device. */
export interface DiagData {
  listings: ListingRecord[];
  missions: MissionRecord[];
  blacklist: BlacklistRecord[];
  blockNotes: BlockNote[];
  blockAreas: AreaNote[];
  relayBlocks: RelayBlockRecord[];
  relays: RelayRecord[];
  orders: StoredOrder[];
  outboxNotes: OutboxNote[];
}

/** `data` as text: why it could not be read. */
export interface DiagView {
  head: DiagHead;
  data: DiagData | string;
}

export function stamp(secs: number | null | undefined): string {
  if (typeof secs !== 'number') return 'no time';
  return `${new Date(secs * 1000).toISOString().slice(0, 19).replace('T', ' ')} UTC`;
}

export function headText(h: DiagHead): string {
  return [
    `Web version: ${h.web}`,
    `App version: ${h.app ?? '-'}`,
    `Update number: ${h.update ?? '-'}`,
    `Platform: ${h.platform}`,
    `Device: ${h.device}`,
    `Time check: ${h.time === null ? 'no validated time' : `validated, ${stamp(h.time)}`}`,
    `Own public key: ${h.pubkey ?? '-'}`,
  ].join('\n');
}

export function diagOverview(s: DiagState): [string, number][] {
  return [
    ['Connected relays', Object.values(s.relays).filter((r) => r.connected).length],
    ['Most at the same time', s.peak],
    ['Failed connections', s.failed],
    ['Lost connections', s.lost],
    ['Requests without an answer in time', s.unanswered],
  ];
}

export const DIAG_COLUMNS = ['Relay', 'Connected', 'Answer time', 'Events', 'Accepted', 'Rejected', 'Last problem'];

/** One row per relay, in the order of DIAG_COLUMNS. */
export function diagRows(s: DiagState): string[][] {
  return Object.entries(s.relays).map(([url, r]) => [
    url,
    r.connected ? 'yes' : 'NO',
    r.answers ? `${Math.round(r.answerMs / r.answers)} ms` : '-',
    String(r.events),
    String(r.ok),
    String(r.rejected),
    r.problem,
  ]);
}

/** A stored relay that is not in use because of its errors, and why. */
function faultOf(record: RelayRecord, now: number | null): 'removed' | 'paused' | null {
  // The place in the sections plays no part in this.
  const relay: Relay = { section: 0, half: 0, ...record };
  if (isRemoved(relay)) return 'removed';
  return now !== null && isPaused(relay, now) ? 'paused' : null;
}

/** The blocked relays and those with errors. */
export function relayStateText(data: DiagData | string, now: number | null): string {
  if (typeof data === 'string') return data;

  const faulty = data.relays.filter((r) => r.strikes > 0);
  const state = (r: RelayRecord) => faultOf(r, now) ?? 'in use';

  return [
    `Blocked relays: ${data.relayBlocks.length}`,
    ...data.relayBlocks.map((b) => `${b.url} | ${b.reason} | blocked ${stamp(b.at)}, until ${stamp(b.expiresAt)}`),
    `Relays with errors: ${faulty.length}`,
    ...faulty.map((r) => `${r.url} | errors: ${r.strikes} | last ${stamp(r.errorAt)} | ${state(r)}`),
  ].join('\n');
}

export function logText(lines: LogRecord[]): string {
  return lines.map((l) => `${stamp(l.time)}  ${l.text}${l.count > 1 ? ` (${l.count}x)` : ''}`).join('\n');
}

/** How often each value occurs, most frequent first. */
function tally(values: string[]): [string, number][] {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]);
}

export function deviceText(data: DiagData | string, own: string | null, seen: Seen | null): string {
  const counterpart = seen?.role === 'provider' ? 'Riders' : 'Drivers';
  const ride = seen
    ? `${counterpart} seen in the current or last ride search: ${seen.keys.length}`
    : 'No ride search since the app was started.';

  if (typeof data === 'string') return `${data}\n${ride}`;

  const mine = (records: { author: string }[]) => records.filter((r) => r.author === own).length;

  return [
    `Listings on this device: ${data.listings.length} (own: ${mine(data.listings)})`,
    ...tally(data.listings.map((l) => l.model)).map(([model, n]) => `  ${model}: ${n}`),
    `Missions on this device: ${data.missions.length} (own: ${mine(data.missions)})`,
    ride,
  ].join('\n');
}

export function blacklistText(data: DiagData | string): string {
  if (typeof data === 'string') return data;

  const notes = new Map(data.blockNotes.map((n) => [n.pubkey, n]));
  const areas = new Map(data.blockAreas.map((a) => [a.pubkey, a.area]));
  // The order in which old entries are dropped, the other way round: by time, then by key.
  const sorted = [...data.blacklist].sort((a, b) => b.at - a.at || (a.pubkey < b.pubkey ? 1 : -1));
  // A key with colons is one blocked entry, named by its slot: only the person makes those.
  const authors = sorted.filter((b) => !b.pubkey.includes(':'));
  const listings = sorted.filter((b) => b.pubkey.includes(':listing-'));
  const missions = sorted.filter((b) => b.pubkey.includes(':mission-'));

  const reasonOf = (b: BlacklistRecord) => (b.pubkey.includes(':') ? BLOCKED_BY_USER : (notes.get(b.pubkey)?.reason ?? '-'));
  const byApp = authors.filter((b) => reasonOf(b) !== BLOCKED_BY_USER);
  // For a block by the app the event that broke a rule says where it is from, for one by the person his tap.
  const areaOf = (b: BlacklistRecord): string => {
    const area =
      reasonOf(b) === BLOCKED_BY_USER
        ? areas.get(b.pubkey)
        : AREA_OF_KIND[Number((notes.get(b.pubkey)?.event as SeenEvent | undefined)?.kind)];
    return area ?? '-';
  };

  const entry = (b: BlacklistRecord): string => {
    const note = notes.get(b.pubkey);
    const lines = ['', b.pubkey];

    if (!b.pubkey.includes(':')) lines.push(`from: ${areaOf(b)}`);
    lines.push(`reason: ${reasonOf(b)}`, `blocked: ${stamp(b.at)}, until ${stamp(b.expiresAt)}`);
    if (note?.event !== undefined) lines.push(`event: ${JSON.stringify(note.event)}`);
    if (note?.decrypted !== undefined) lines.push(`decrypted: ${note.decrypted}`);

    return lines.join('\n');
  };

  const newest = (what: string, records: BlacklistRecord[]): string[] => {
    const shown = records.slice(0, BLOCK_NOTES_MAX);
    return ['', `Newest ${shown.length} blocked ${what}:`, ...shown.map(entry)];
  };

  return [
    `Blocked authors: ${authors.length}`,
    ...tally(authors.map(areaOf)).map(([area, n]) => `  from ${area}: ${n}`),
    `  by the app: ${byApp.length}`,
    ...tally(byApp.map(reasonOf)).map(([reason, n]) => `    ${n} x ${reason}`),
    `  by you: ${authors.length - byApp.length}`,
    `Blocked listings: ${listings.length}`,
    `Blocked missions: ${missions.length}`,
    ...newest('authors', authors),
    ...newest('listings', listings),
    ...newest('missions', missions),
  ].join('\n');
}

/** What an entry of the outbox is, what it waits for and since when. */
function orderText(order: StoredOrder, own: string | null, notes: OutboxNote[]): string {
  let what: string;
  let waits: string;
  let since: number | null;

  if (order.kind === 'delete' || order.kind === 'rollback') {
    const dTag = order.event.tags.find((t) => t[0] === 'd')?.[1];
    since = order.event.created_at;

    if (order.kind === 'delete') {
      what = `Deletion of ${dTag}`;
      waits = order.done
        ? `confirmed by every section; still to be passed to: ${order.also.join(', ') || '-'}`
        : 'every section of relays to confirm it';
    } else {
      what = `Rollback of “${order.title}” (${dTag})`;
      waits = order.held ? 'the publish to finish' : 'every section of relays to confirm it';
    }
  } else {
    since = notes.find((n) => n.id === order.id)?.since ?? null;
    what = order.kind === 'block' ? `Block of ${order.to}` : `Ride message “${order.kind}” to ${order.to}`;
    waits = order.kind === 'block' ? 'a validated time' : `a relay of the match to confirm it (${order.relays.join(', ')})`;
  }

  if (order.from !== own) waits = `the key it was given with (${order.from}); then: ${waits}`;

  return [what, `  waits for: ${waits}`, `  since: ${stamp(since)}`].join('\n');
}

export function outboxText(data: DiagData | string, own: string | null): string {
  if (typeof data === 'string') return data;
  return [`Entries in the outbox: ${data.orders.length}`, ...data.orders.map((o) => orderText(o, own, data.outboxNotes))].join('\n');
}

/** Everything as plain text, uncut: what "Save" writes. */
export function diagReport(view: DiagView, s: DiagState): string {
  const { head, data } = view;

  return [
    'Cloud Atlas OS diagnosis',
    headText(head),
    '',
    '== Relays ==',
    ...diagOverview(s).map(([label, value]) => `${label}: ${value}`),
    DIAG_COLUMNS.join(' | '),
    ...diagRows(s).map((row) => row.join(' | ')),
    relayStateText(data, head.time),
    ...(s.eventTest ? ['', '== Event test ==', eventTestText(s.eventTest)] : []),
    ...(s.relayEvents.found ? ['', '== Relay events ==', relayEventText(relayEventView(s.relayEvents, data, head.relays, head.time))] : []),
    'Log:',
    logText(s.lines),
    '',
    '== Device ==',
    deviceText(data, head.pubkey, s.seen),
    '',
    '== Blacklist ==',
    blacklistText(data),
    '',
    '== Outbox ==',
    outboxText(data, head.pubkey),
    '',
  ].join('\n');
}

// ─── Reading the device, and the file ──────────────────────────────────

function readHead(): DiagHead {
  const app = shell();
  const info: { platform: string; version: string; update: number; device: string } | null = app ? JSON.parse(app.info()) : null;

  return {
    web: WEB_VERSION,
    platform: info?.platform ?? 'Web',
    app: info?.version ?? null,
    update: info?.update ?? null,
    device: info?.device ?? navigator.userAgent,
    time: readTime(),
    pubkey: ownKey(),
    relays: appSide?.relays() ?? [],
  };
}

async function readData(): Promise<DiagData | string> {
  try {
    await noteOutbox();
    await noteWrites;
    const db = await getDb();
    const own = await diagDb();
    const [listings, missions, blacklist, blockNotes, blockAreas, relayBlocks, relays, orders, outboxNotes] = await Promise.all([
      db.getAll<ListingRecord>(STORE_LISTINGS),
      db.getAll<MissionRecord>(STORE_MISSIONS),
      db.getAll<BlacklistRecord>(STORE_BLACKLIST),
      own.getAll<BlockNote>('blocks'),
      own.getAll<AreaNote>('areas'),
      db.getAll<RelayBlockRecord>(STORE_RELAY_BLOCKS),
      db.getAll<RelayRecord>(STORE_RELAYS),
      loadLiveOrders(),
      own.getAll<OutboxNote>('outbox'),
    ]);
    return { listings, missions, blacklist, blockNotes, blockAreas, relayBlocks, relays, orders, outboxNotes };
  } catch (err) {
    return `The device data could not be read: ${describe(err)}`;
  }
}

export const diagView = writable<DiagView | null>(null);
/** What became of the last "Save". */
export const diagSaved = writable('');

/** Reads what the window shows. */
export async function diagRefresh(): Promise<DiagView> {
  const view = { head: readHead(), data: await readData() };
  diagView.set(view);
  return view;
}

/** Writes everything to a text file: the app puts it into the downloads folder, a browser downloads it. */
export async function diagSave(): Promise<void> {
  diagSaved.set('Saving…');

  try {
    const view = await diagRefresh();
    const text = diagReport(view, get(liveDiag));
    const at = view.head.time === null ? '' : `-${stamp(view.head.time).slice(0, 19).replace(/[ :]/g, '-')}`;
    const name = `cloud-atlas-diagnosis${at}.txt`;
    const app = shell();

    if (app) {
      const problem = app.save(name, text);
      diagSaved.set(problem ? `Not saved: ${problem}` : `Saved in Downloads: ${name}`);
    } else {
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
      link.download = name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href));
      diagSaved.set(`Download started: ${name}`);
    }
  } catch (err) {
    diagSaved.set(`Not saved: ${describe(err)}`);
  }
}

// ─── Connection test ───────────────────────────────────────────────────
//
// Its own connections, beside those of the client: nothing of it is counted above.

const TEST_STAGES = [15, 30, 42, 60];
const TEST_TIMEOUT_MS = 10_000;

/** Tested relays (30 of 30 events delivered, no sign-in, no drop), fastest first, one per main domain, none of the client's own. */
const TEST_RELAYS = [
  'wss://sign.siamstr.com',
  'wss://veil.contact',
  'wss://strfry-relay.imdev.works',
  'wss://strfry.jeannesbryan.my.id',
  'wss://x.kojira.io',
  'wss://syb.lol',
  'wss://strfry.elswa-dev.online',
  'wss://test.relays.nuts.cash',
  'wss://relay.vrtmrz.net',
  'wss://relay2.ngengine.org',
  'wss://relay.wavlake.com',
  'wss://temp.iris.to',
  'wss://relay2.orangesync.tech',
  'wss://rilo.nostria.app',
  'wss://relay.tortuganet.com',
  'wss://relay.t6x.host',
  'wss://strfry.bonsai.com',
  'wss://strfry.shock.network',
  'wss://relay.trustr.ing',
  'wss://staging.brainstorm.world/relay',
  'wss://relay2.veganostr.com',
  'wss://relay.snotr.nl:49999',
  'wss://relay.snort.social',
  'wss://testr.nymble.world',
  'wss://towarzystwo.czas.live',
  'wss://strfry.throwawayaccount.com',
  'wss://relay.silentmode.st',
  'wss://spamspamspamspam.rest',
  'wss://relay.sigit.io',
  'wss://slick.mjex.me',
  'wss://relay.siamdev.cc',
  'wss://testnet.samt.st',
  'wss://ynostr.yael.at',
  'wss://relay.sharegap.net',
  'wss://schnorr.me',
  'wss://relay2.angor.io',
  'wss://relayrs.notoshi.win',
  'wss://relay.satsapp.me',
  'wss://relay.shadowbip.com',
  'wss://relay.satlantis.io',
  'wss://relay.sincensura.org',
  'wss://relay.ru.ac.th',
  'wss://relay.rebelbase.social',
  'wss://relay.reckless.plebeian.app',
  'wss://relay.pprgb.app',
  'wss://relay.qstr.app',
  'wss://relay.plebeian.market',
  'wss://relay.pornstr.net',
  'wss://relay.pigeoncoin.net',
  'wss://relay.phostrich.com',
  'wss://relay.paywithflash.com',
  'wss://relay.paulstephenborile.com',
  'wss://relay.paytaca.com',
  'wss://relay.openresist.com',
  'wss://relay.pacsarcade.org',
  'wss://relay.nyxmesh.net',
  'wss://relay.nostx.io',
  'wss://relay.nostrsigil.com',
  'wss://relay.nostrops.com',
  'wss://relay.nostrnostr.net',
];

/** One test connection: told once whether it opened, and once when it is over. */
function probe(url: string) {
  let ws: WebSocket | null = null;
  let settle: () => void = () => {};
  let end: () => void = () => {};
  const settled = new Promise<void>((resolve) => (settle = resolve));
  const ended = new Promise<void>((resolve) => (end = resolve));
  const timer = setTimeout(() => settle(), TEST_TIMEOUT_MS);

  try {
    ws = new WebSocket(url);
    ws.onopen = () => settle();
    ws.onclose = () => {
      settle();
      end();
    };
  } catch {
    settle();
    end();
  }

  return {
    url,
    settled: settled.then(() => clearTimeout(timer)),
    isOpen: () => ws?.readyState === WebSocket.OPEN,
    close: () => {
      ws?.close();
      return ended;
    },
  };
}

/** Holds 15, 30, 42 and 60 connections at once, one stage after the other, and closes each stage again. */
export async function runConnectionTest(): Promise<void> {
  if (get(liveDiag).testing) return;
  count((s) => (s.testing = true));

  for (const size of TEST_STAGES) {
    const probes = TEST_RELAYS.slice(0, size).map(probe);
    await Promise.all(probes.map((p) => p.settled));

    const missing = probes.filter((p) => !p.isOpen()).map((p) => short(p.url));
    diagLine(`Connection test ${size}: ${size - missing.length} connected at once${missing.length ? `, not connected: ${missing.join(', ')}` : ''}`);

    await Promise.all(probes.map((p) => p.close()));
  }

  count((s) => (s.testing = false));
}

// ─── Event test ────────────────────────────────────────────────────────
//
// What every relay does with events like ours. A throwaway key and a label of its own: nobody's app asks for these.

const TEST_LABEL = 'caos-event-test';
/** The app itself never receives it (it is read by update.js, by the author's key alone). */
const UPDATE_KIND = 30083;
/** Test events are gone after this time. */
const TEST_EVENT_TTL_SECS = 120;
/** The event that has to expire lives this long, and is asked for after twice as long. */
const TEST_EXPIRY_SECS = 3;
const TEST_INSTANT_LIMIT_MS = 5_000;
const NIP11_LIMIT_MS = 10_000;

export const EVENT_TEST_CHECKS = [
  'Accepted', 'Found', 'Label filter', 'Deletion', 'Expiry', '10 filters', 'Largest event', 'Instant delivery', 'Quick succession',
] as const;
type Check = (typeof EVENT_TEST_CHECKS)[number];

export interface RelayTest {
  url: string;
  /** What is missing here was not run. */
  checks: Partial<Record<Check, boolean>>;
  problem: string;
  /** The relay's information document (NIP-11), or why there is none. */
  info: Record<string, any> | string;
}

export const EVENT_TEST_COLUMNS = ['Relay', ...EVENT_TEST_CHECKS, 'Info (NIP-11)', 'Problem'];

/** What the relay says about itself, as one line. */
export function infoText(info: RelayTest['info']): string {
  if (typeof info === 'string') return info;
  const software = [info.software, info.version].filter(Boolean).join(' ');
  const limits = Object.entries(info.limitation ?? {}).map(([name, value]) => `${name}=${value}`);
  return [software, ...limits].filter(Boolean).join(', ') || '-';
}

/** One row per tested relay, in the order of EVENT_TEST_COLUMNS. */
export function eventTestRows(results: RelayTest[]): string[][] {
  return [...results]
    .sort((a, b) => a.url.localeCompare(b.url))
    .map((r) => [
      short(r.url),
      ...EVENT_TEST_CHECKS.map((check) => (r.checks[check] === undefined ? '-' : r.checks[check] ? 'yes' : 'NO')),
      infoText(r.info),
      r.problem,
    ]);
}

export function eventTestText(test: NonNullable<DiagState['eventTest']>): string {
  return [
    `Relays tested: ${test.results.length} of ${test.total}`,
    EVENT_TEST_COLUMNS.join(' | '),
    ...eventTestRows(test.results).map((row) => row.join(' | ')),
    '',
    'Relay information (NIP-11):',
    ...test.results.map((r) => `${r.url}: ${typeof r.info === 'string' ? r.info : JSON.stringify(r.info)}`),
  ].join('\n');
}

async function relayInfo(url: string): Promise<RelayTest['info']> {
  try {
    const answer = await fetch(url.replace(/^ws/, 'http'), {
      headers: { Accept: 'application/nostr+json' },
      signal: AbortSignal.timeout(NIP11_LIMIT_MS),
    });
    if (!answer.ok) return `no info (HTTP ${answer.status})`;
    const body = await answer.json();
    return body && typeof body === 'object' ? body : 'no info (not a JSON object)';
  } catch (err) {
    return `no info (${err instanceof Error ? err.message : String(err)})`;
  }
}

/** The checks on one connected relay, in order; each writes its result. */
async function testLine(client: NostrClient, secretKey: Uint8Array, line: RelayLine, checks: RelayTest['checks']): Promise<void> {
  const now = () => readTime()!;
  const me = client.pubkey;
  const authors = [me];
  const sign = (kind: number, dTag: string, tags: string[][] = [], content = '{}', createdAt = now(), ttl = TEST_EVENT_TTL_SECS) =>
    client.signReplaceable({ kind, dTag, tags: [...tags, ['expiration', String(createdAt + ttl)]], content, createdAt });
  /** The ids a complete answer holds; an incomplete one holds nothing. */
  const ask = async (filter: NostrFilter | NostrFilter[]) => {
    const answer = await line.request(filter);
    const ids = new Set(answer.complete ? answer.events.map((e) => (e as NostrEvent | null)?.id) : []);
    return { complete: answer.complete, has: (event: NostrEvent) => ids.has(event.id) };
  };

  const listingTags = [['domain', 'food'], ['model', 'meal_sharing'], ['t', 'listing-meal_sharing'], ['m', 'x'], ['g', 's0000'], ['g', 's000']];
  const listing = sign(LISTING_KIND, 'listing-0', listingTags);
  const events = [
    listing,
    sign(LIVE_KIND, 'event-test', [['t', 'need-ridehailing'], ['g', 's000'], ['m', 'person:money:car']]),
    sign(MISSION_KIND, 'mission-0', [['t', 'mission'], ['g', 's00000']]),
    client.signEncrypted(me, '{}', now(), [['d', 'pos-event-test'], ['expiration', String(now() + TEST_EVENT_TTL_SECS)]], POSITION_KIND),
    sign(RELAY_KIND, line.url, [], ''),
    sign(UPDATE_KIND, 'UPDATE'),
    sign(BEACON_KIND, BEACON_D_TAG, [['g', 's000']], ''),
  ];

  let accepted = true;
  for (const event of events) accepted = (await line.send(event)) && accepted;
  checks['Accepted'] = accepted;

  const found = await ask({ kinds: events.map((e) => e.kind), authors });
  checks['Found'] = events.every(found.has);

  // One listing under another label must stay out of the answer.
  const other = new NostrClient(secretKey, { label: `${TEST_LABEL}-other` });
  const foreign = other.signReplaceable({
    kind: LISTING_KIND, dTag: 'listing-1', content: '{}', createdAt: now(),
    tags: [...listingTags, ['expiration', String(now() + TEST_EVENT_TTL_SECS)]],
  });
  const sent = await line.send(foreign);
  const byLabel = await ask({ kinds: [LISTING_KIND], authors });
  const byType = await ask({ kinds: [LISTING_KIND], authors, '#t': ['listing-meal_sharing'] });
  checks['Label filter'] = sent && byLabel.has(listing) && !byLabel.has(foreign) && byType.has(listing) && !byType.has(foreign);

  // A deletion is a newer event in the same place: the relay must keep only that one.
  const gone = sign(LISTING_KIND, 'listing-0', [['t', 'DELETE']], '', listing.created_at + 1);
  const deleted = await line.send(gone);
  const slot = await ask({ kinds: [LISTING_KIND], authors, '#d': ['listing-0'] });
  checks['Deletion'] = deleted && slot.has(gone) && !slot.has(listing);

  const brief = sign(LISTING_KIND, 'listing-2', [], '{}', now(), TEST_EXPIRY_SECS);
  const briefTaken = await line.send(brief);
  await new Promise((resolve) => setTimeout(resolve, TEST_EXPIRY_SECS * 2000));
  const later = await ask({ ids: [brief.id] });
  checks['Expiry'] = briefTaken && later.complete && !later.has(brief);

  const burst = Array.from({ length: 10 }, (_, i) => sign(LIVE_KIND, `burst-${i}`));
  const burstTaken = await Promise.all(burst.map((e) => line.send(e)));
  checks['Quick succession'] = burstTaken.every(Boolean);

  // Ten questions in one request: what the relay took has to come back.
  const ten = await ask(burst.map((_, i) => ({ kinds: [LIVE_KIND], authors, '#d': [`burst-${i}`] })));
  checks['10 filters'] = ten.complete && burst.every((e, i) => !burstTaken[i] || ten.has(e));

  const large = sign(MISSION_KIND, 'mission-1', [], 'x'.repeat(MAX_CONTENT_CHARS));
  const largeTaken = await line.send(large);
  checks['Largest event'] = largeTaken && (await ask({ ids: [large.id] })).has(large);

  const instant = sign(LIVE_KIND, 'instant');
  let arrived: () => void = () => {};
  const arrival = new Promise<boolean>((resolve) => (arrived = () => resolve(true)));
  const sub = client.subscribe('instant', [line.url], { kinds: [LIVE_KIND], authors, '#d': ['instant'] }, (event) => {
    if ((event as NostrEvent | null)?.id === instant.id) arrived();
  });
  const published = await line.send(instant);
  let limit: ReturnType<typeof setTimeout> | undefined;
  checks['Instant delivery'] =
    published && (await Promise.race([arrival, new Promise<boolean>((resolve) => (limit = setTimeout(() => resolve(false), TEST_INSTANT_LIMIT_MS)))]));
  clearTimeout(limit);
  sub.close();
}

async function testRelay(url: string): Promise<RelayTest> {
  const { secretKey } = generateKeypair();
  const client = new NostrClient(secretKey, { label: TEST_LABEL });
  const result: RelayTest = { url, checks: {}, problem: '', info: '' };
  const info = relayInfo(url);

  try {
    const use = await client.use(url, (line) => testLine(client, secretKey, line, result.checks));
    if (use.state !== 'used') result.problem = 'not connected';
    else if (use.lost) result.problem = 'connection lost';
  } catch (err) {
    result.problem = describe(err);
  } finally {
    client.disconnect();
  }

  result.info = await info;
  return result;
}

/** Tests every relay of the list, as many at a time as the app itself connects. */
export async function runEventTest(): Promise<void> {
  if (get(liveDiag).testing || !appSide) return;
  if (readTime() === null) {
    diagLine('Event test not started: no validated time');
    return;
  }

  const queue = appSide.relays();
  count((s) => {
    s.testing = true;
    s.eventTest = { total: queue.length, results: [] };
  });

  const next = async () => {
    for (let url = queue.shift(); url; url = queue.shift()) {
      const result = await testRelay(url);
      count((s) => s.eventTest!.results.push(result));
    }
  };

  await Promise.all(Array.from({ length: MAX_OPEN_RELAYS }, next));
  count((s) => (s.testing = false));
}

// ─── Relay events ──────────────────────────────────────────────────────
//
// Which relays of this device the others can learn of: one relay event per address has to lie on the relays.

/** Asks the relays of one section for all relay events, as the app does at its start. */
export async function runRelayEvents(): Promise<void> {
  const app = appSide;
  const network = app?.network();
  if (!app || !network || get(liveDiag).relayEvents.asking) return;

  count((s) => (s.relayEvents = { ...s.relayEvents, asking: true, note: 'Asking…' }));

  /** Per address the authors of its relay events. */
  const authors = new Map<string, Set<string>>();
  let found: Record<string, number> | null = null;
  let note = '';

  try {
    const asked = await network.ask(async (line) => {
      const answer = await line.request(buildFilter({ kinds: [RELAY_KIND] }));
      const results = await app.ingest(answer.events.map((raw) => ({ raw, relay: line.url })));

      results.forEach((result, i) => {
        if (result.status !== 'relay') return;
        const held = authors.get(result.url) ?? new Set<string>();
        authors.set(result.url, held.add((answer.events[i] as NostrEvent).pubkey));
      });

      return { answered: answer.complete, value: null };
    });

    if (asked.reached) found = Object.fromEntries([...authors].map(([url, keys]) => [url, keys.size]));
    if (!asked.reached) note = 'No relay could be asked.';
    else if (!asked.complete) note = 'Not every relay of the section answered.';
  } catch (err) {
    note = `The query failed: ${describe(err)}`;
  }

  // The send times as they are now.
  await diagRefresh();
  count((s) => (s.relayEvents = { asking: false, found: found ?? s.relayEvents.found, note }));
}

export const RELAY_EVENT_COLUMNS = ['Relay', 'Relay events', 'Send at'];

export interface RelayEventView {
  /** Label and number. */
  totals: [string, number][];
  /** The missing ones first. */
  rows: string[][];
}

/** The relays of this device against the relay events found, in the order of RELAY_EVENT_COLUMNS. */
export function relayEventView(events: RelayEvents, data: DiagData | string, relays: string[], now: number | null): RelayEventView {
  const found = events.found ?? {};
  const stored = new Map(typeof data === 'string' ? [] : data.relays.map((r) => [r.url, r]));

  const sendAt = (url: string) => {
    const record = stored.get(url);
    if (!record) return 'not planned';
    return faultOf(record, now) ?? (record.sendAt === null ? 'not planned' : stamp(record.sendAt));
  };

  const missing = relays.filter((url) => !found[url]).sort();
  const there = relays.filter((url) => found[url]).sort();

  return {
    totals: [
      ['Relays on this device', relays.length],
      ['With a relay event on the relays', there.length],
      ['Missing', missing.length],
    ],
    rows: [
      ...missing.map((url) => [short(url), '0', sendAt(url)]),
      ...there.map((url) => [short(url), String(found[url]), '-']),
    ],
  };
}

export function relayEventText(view: RelayEventView): string {
  return [
    ...view.totals.map(([label, value]) => `${label}: ${value}`),
    RELAY_EVENT_COLUMNS.join(' | '),
    ...view.rows.map((row) => row.join(' | ')),
  ].join('\n');
}

// ─── Swarm map ─────────────────────────────────────────────────────────
//
// Where the app is used: one dot per geohash of 4 characters, about 20 km.

export function diagLiveSeen(geohash: string): void {
  const cell = geohash.slice(0, BEACON_GEOHASH_PRECISION);
  count((s) => {
    if (!s.swarm.live.includes(cell)) s.swarm.live.push(cell);
  });
}

export function diagBeacon(pubkey: string, beacon: Beacon): void {
  count((s) => {
    const held = s.swarm.beacons[pubkey];
    if (!held || held.createdAt < beacon.createdAt) s.swarm.beacons[pubkey] = beacon;
  });
}

/** The beacons the relays of one section hold, page by page; each arrives through diagBeacon. False if none answered. */
async function scanBeacons(app: DiagApp): Promise<boolean> {
  const now = await app.now();
  const network = app.network();
  if (now === null || !network) return false;

  const asked = await network.ask(
    async (line) => {
      let answered = true;
      const run = await runRelayPages(
        app.page(line, QUERY_TIMEOUT_MS, () => (answered = false)),
        buildFilter({ kinds: [BEACON_KIND] }),
        { since: now - BEACON_TTL_SECS, limit: PAGE_LIMIT, maxPages: Infinity },
      );
      return { answered: answered && run.complete, value: null };
    },
    { timeoutMs: QUERY_TIMEOUT_MS },
  );

  return asked.reached;
}

/** Asks for the beacons anew; what comes back replaces the beacon dots. */
export async function runSwarmScan(): Promise<void> {
  if (get(liveDiag).swarm.scanning || !appSide) return;
  const before = get(liveDiag).swarm.beacons;
  count((s) => {
    s.swarm.scanning = true;
    s.swarm.beacons = {};
    s.swarm.note = 'Scanning…';
  });

  let reached = false;
  try {
    reached = await scanBeacons(appSide);
  } catch (err) {
    diagLine(`Swarm-Scan: ${describe(err)}`);
  }

  count((s) => {
    s.swarm.scanning = false;
    if (!reached) s.swarm.beacons = before;
    s.swarm.note = reached ? `Beacons found: ${Object.keys(s.swarm.beacons).length}` : 'No relay could be asked; the dots are as they were.';
  });
}

export interface Dot {
  lat: number;
  lon: number;
}

/** The middle of a mission area; one that crosses the date line has its west east of its east. */
function middle(area: { west: number; south: number; east: number; north: number }): Dot {
  const lon = (area.west + area.east + (area.east < area.west ? 360 : 0)) / 2;
  return { lat: (area.south + area.north) / 2, lon: lon > 180 ? lon - 360 : lon };
}

/**
 * The dots of the map: every geohash once, from the valid listings and missions of the device, the LIVE claims and
 * the beacons; `own` is where this device is.
 */
export function swarmDots(data: DiagData | string, swarm: Swarm, position: { lat: number; lon: number } | null, now: number | null): { own: Dot | null; others: Dot[] } {
  const cellOf = (dot: Dot) => encode(dot.lat, dot.lon, BEACON_GEOHASH_PRECISION);
  const dotOf = (cell: string): Dot => {
    const { lat, lon } = decode(cell);
    return { lat, lon };
  };

  const cells = new Set<string>([...swarm.live, ...Object.values(swarm.beacons).map((b) => b.geohash)]);

  if (typeof data !== 'string') {
    const valid = (r: { expiresAt: number }) => now === null || r.expiresAt > now;
    for (const l of data.listings.filter(valid)) {
      if (l.location) cells.add(cellOf({ lat: l.location.latitude, lon: l.location.longitude }));
    }
    for (const m of data.missions.filter(valid)) {
      cells.add(cellOf(m.location.kind === 'point' ? { lat: m.location.latitude, lon: m.location.longitude } : middle(m.location)));
    }
  }

  const own = position ? cellOf(position) : null;
  if (own) cells.delete(own);

  return { own: own ? dotOf(own) : null, others: [...cells].map(dotOf) };
}

/** The dots as the window shows them right now. */
export function diagDots(data: DiagData | string, swarm: Swarm) {
  return swarmDots(data, swarm, appSide?.position() ?? null, readTime());
}
