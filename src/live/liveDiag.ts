// DIAG: the diagnosis of the app as it runs on real devices: relay connections, what is on the device, the
// blacklist, the outbox and a log that stays across restarts. The window (LiveDiag.svelte) opens with a code and
// its "Save" writes all of it to a text file. Lines marked DIAG elsewhere report into it.
//
// Connections are counted from the app start on, for everything that goes through the client.
import { writable, get } from 'svelte/store';
import type { Readable } from 'svelte/store';
import { version as WEB_VERSION } from '../../package.json';
import { PUBLISH_CONFIRM_TIMEOUT_MS, type NostrClient, type RelayLink } from '../nostr';
import {
  getDb,
  BLOCKED_BY_USER,
  EVIDENCE_MAX_ENTRIES,
  STORE_BLACKLIST,
  STORE_EVIDENCE,
  STORE_LISTINGS,
  STORE_LOG,
  STORE_MISSIONS,
  STORE_RELAY_BLOCKS,
  STORE_RELAYS,
  type BlacklistRecord,
  type EvidenceRecord,
  type LogRecord,
  type RelayBlockRecord,
  type RelayRecord,
} from '../orchestrator/appDb';
import { isPaused, isRemoved } from '../orchestrator/relayList';
import type { AppState, ListingRecord, MissionRecord } from '../orchestrator/appStore';
import { shell } from '../shared/shell';
import { loadLiveOrders, type StoredOrder } from './liveSessionStore';

export const LOG_MAX_LINES = 1000;
/** How long a request may wait for its EOSE; an event waits as long for its OK as a publish does. */
const EOSE_LIMIT_MS = 15_000;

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

export const liveDiag = writable<DiagState>({ relays: {}, peak: 0, failed: 0, lost: 0, unanswered: 0, testing: false, lines: [], seen: null });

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

/** Before the client connects: from here on everything it does is counted. */
export function diagAttach(client: NostrClient, time: () => number | null): void {
  readTime = time;
  ownKey = () => client.pubkey;
  client.onLink = diagLink;
  client.onSend = diagSend;
  client.onFrame = diagFrame;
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

/** The same thing as the last line (every heartbeat, every relay) is counted, not repeated. */
export function addLogLine(lines: LogRecord[], time: number | null, text: string): LogRecord[] {
  const last = lines[lines.length - 1];
  if (last && last.text === text) return [...lines.slice(0, -1), { ...last, time, count: last.count + 1 }];
  return [...lines, { seq: (last?.seq ?? 0) + 1, time, text, count: 1 }].slice(-LOG_MAX_LINES);
}

/** The lines written before the stored ones were read go after them. */
export function joinLog(stored: LogRecord[], fresh: LogRecord[]): LogRecord[] {
  const from = stored[stored.length - 1]?.seq ?? 0;
  return [...stored, ...fresh.map((line, i) => ({ ...line, seq: from + i + 1 }))].slice(-LOG_MAX_LINES);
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
      const db = await getDb();

      if (!logLoaded) {
        const stored = await db.getAll<LogRecord>(STORE_LOG);
        count((s) => (s.lines = joinLog(stored, s.lines)));
        savedSeq = stored[stored.length - 1]?.seq ?? 0;
        logLoaded = true;
      }

      const { lines } = get(liveDiag);
      const last = lines[lines.length - 1];
      if (!last) return;

      await db.runTransaction(STORE_LOG, 'readwrite', (tx) => {
        const store = tx.objectStore(STORE_LOG);
        // The last saved line is written again: it may have been counted up since.
        for (const line of lines) if (line.seq >= savedSeq) store.put(line);
        store.delete(IDBKeyRange.upperBound(last.seq - LOG_MAX_LINES));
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

/** What the person is told (errors, toasts, the course of a ride) goes into the log as it appears. */
export function diagFollow(app: Readable<AppState>): () => void {
  const last: Record<string, string> = {};

  const note = (name: string, value: string | null | undefined) => {
    if ((value ?? '') === (last[name] ?? '')) return;
    last[name] = value ?? '';
    if (value) diagLine(`${name}: ${value}`);
  };

  return app.subscribe((s) => {
    note('Error shown', s.lastError);
    note('Toast shown', s.toast);
    note('Ride did not start', s.liveStart && !s.liveStart.busy ? s.liveStart.text : null);
    note('Ride', s.live?.status);
    note('Ride notice', s.live?.notice);
    note('Ride ended because', s.live?.endReason);
  });
}

/** An event that was not taken in, as it arrived. */
export function diagDiscarded(item: { raw: unknown; relay?: string }, result: { status: string; reason?: string }): void {
  let event = item.raw as { kind?: unknown; pubkey?: unknown } | null;

  if (typeof item.raw === 'string') {
    try {
      event = JSON.parse(item.raw);
    } catch {
      event = null;
    }
  }

  diagLine(
    `Discarded event kind ${event?.kind ?? '?'} from ${event?.pubkey ?? '?'}${item.relay ? ` via ${short(item.relay)}` : ''}: ${result.reason ?? result.status}`,
  );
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
}

/** What is stored on the device. */
export interface DiagData {
  listings: ListingRecord[];
  missions: MissionRecord[];
  blacklist: BlacklistRecord[];
  evidence: EvidenceRecord[];
  relayBlocks: RelayBlockRecord[];
  relays: RelayRecord[];
  orders: StoredOrder[];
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

/** The blocked relays and those with errors. */
export function relayStateText(data: DiagData | string, now: number | null): string {
  if (typeof data === 'string') return data;

  const faulty = data.relays.filter((r) => r.strikes > 0);
  const state = (r: RelayRecord) => {
    if (isRemoved(r)) return 'removed';
    return now !== null && isPaused(r, now) ? 'paused' : 'in use';
  };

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

  const byApp = data.blacklist.filter((b) => b.reason !== BLOCKED_BY_USER);
  const newest = [...data.blacklist].sort((a, b) => b.at - a.at).slice(0, EVIDENCE_MAX_ENTRIES);
  const proofs = new Map(data.evidence.map((e) => [e.pubkey, e]));

  const entry = (b: BlacklistRecord): string => {
    const proof = proofs.get(b.pubkey);
    const lines = ['', b.pubkey, `reason: ${b.reason}`, `blocked: ${stamp(b.at)}, until ${stamp(b.expiresAt)}`];

    if (proof && proof.at === b.at && b.reason !== BLOCKED_BY_USER) {
      lines.push(`event: ${JSON.stringify(proof.event)}`);
      if (proof.decrypted !== undefined) lines.push(`decrypted: ${proof.decrypted}`);
    }

    return lines.join('\n');
  };

  return [
    `Blocked keys: ${data.blacklist.length}`,
    `Blocked by the app: ${byApp.length}`,
    ...tally(byApp.map((b) => b.reason)).map(([reason, n]) => `  ${n} x ${reason}`),
    `Blocked by you: ${data.blacklist.length - byApp.length}`,
    '',
    `Newest ${newest.length} entries:`,
    ...newest.map(entry),
  ].join('\n');
}

/** What an entry of the outbox is, what it waits for and since when. */
function orderText(order: StoredOrder, own: string | null): string {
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
    since = order.since;
    what = order.kind === 'block' ? `Block of ${order.to}` : `Ride message “${order.kind}” to ${order.to}`;
    waits = order.kind === 'block' ? 'a validated time' : `a relay of the match to confirm it (${order.relays.join(', ')})`;
  }

  if (order.from !== own) waits = `the key it was given with (${order.from}); then: ${waits}`;

  return [what, `  waits for: ${waits}`, `  since: ${stamp(since)}`].join('\n');
}

export function outboxText(data: DiagData | string, own: string | null): string {
  if (typeof data === 'string') return data;
  return [`Entries in the outbox: ${data.orders.length}`, ...data.orders.map((o) => orderText(o, own))].join('\n');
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
  };
}

async function readData(): Promise<DiagData | string> {
  try {
    const db = await getDb();
    const [listings, missions, blacklist, evidence, relayBlocks, relays, orders] = await Promise.all([
      db.getAll<ListingRecord>(STORE_LISTINGS),
      db.getAll<MissionRecord>(STORE_MISSIONS),
      db.getAll<BlacklistRecord>(STORE_BLACKLIST),
      db.getAll<EvidenceRecord>(STORE_EVIDENCE),
      db.getAll<RelayBlockRecord>(STORE_RELAY_BLOCKS),
      db.getAll<RelayRecord>(STORE_RELAYS),
      loadLiveOrders(),
    ]);
    return { listings, missions, blacklist, evidence, relayBlocks, relays, orders };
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
