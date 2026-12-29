// DIAG: temporary diagnosis of the relay connections on real devices. To remove: delete this file and LiveDiag.svelte,
// and every line marked DIAG (liveRuntime.ts, nostr.ts, Orchestrator.svelte, OverlayLayer.svelte, TimeSync.ts).
//
// Counts from the app start on, for everything that goes through the client: LIVE, missions and listings.
import { writable, get } from 'svelte/store';
import { PUBLISH_CONFIRM_TIMEOUT_MS, type NostrClient, type RelayLink } from '../nostr';

export const DIAG_VERSION = 'Diagnose 4';
const MAX_LINES = 60;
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
  lines: string[];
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

export const liveDiag = writable<DiagState>({ relays: {}, peak: 0, failed: 0, lost: 0, unanswered: 0, testing: false, lines: [] });

/** The validated time in unix seconds, or null: the device clock is not read here. */
let readTime: () => number | null = () => null;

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
  client.onLink = diagLink;
  client.onSend = diagSend;
  client.onFrame = diagFrame;
}

export function diagLine(text: string): void {
  // Written once the caller is done: TimeSync writes a line from inside `cachedNow()`, so asking
  // for the time right away would call it again from within itself, without end.
  queueMicrotask(() => {
    const now = readTime();
    const time = now === null ? '--:--:--' : new Date(now * 1000).toISOString().slice(11, 19);

    count((s) => {
      // The same thing again (every heartbeat, every relay) is counted, not repeated.
      const last = s.lines[s.lines.length - 1];
      const match = last?.match(/^\S+ (.*?)(?: \((\d+)x\))?$/);
      if (match && match[1] === text) s.lines[s.lines.length - 1] = `${time} ${text} (${Number(match[2] ?? 1) + 1}x)`;
      else s.lines = [...s.lines, `${time} ${text}`].slice(-MAX_LINES);
    });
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
      r.problem = 'Verbindung fehlgeschlagen';
    } else if (link === 'lost') {
      s.lost += 1;
      r.problem = 'Verbindung abgebrochen';
    }
  });

  if (link === 'open') diagLine(`Verbunden: ${short(url)}`);
  else if (link === 'failed') diagLine(`Verbindung fehlgeschlagen: ${short(url)}`);
  else if (link === 'lost') diagLine(`Verbindung abgebrochen: ${short(url)}`);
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

  if (type === 'REQ') expect(url, `${url} REQ ${a}`, EOSE_LIMIT_MS, 'keine Antwort auf eine Abfrage');
  else if (type === 'EVENT') expect(url, `${url} EVENT ${(a as { id: string }).id}`, PUBLISH_CONFIRM_TIMEOUT_MS, 'kein OK für ein Event');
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
        r.problem = `abgelehnt: ${String(c)}`;
      }
    } else if (type === 'CLOSED') r.problem = `Abo geschlossen: ${String(b)}`;
    else if (type === 'NOTICE') r.problem = `Hinweis: ${String(a)}`;
    else if (type === 'AUTH') r.problem = 'verlangt Anmeldung (AUTH)';
  });
}

// ─── What the window shows ─────────────────────────────────────────────

export function diagOverview(s: DiagState): [string, number][] {
  return [
    ['Verbundene Relays', Object.values(s.relays).filter((r) => r.connected).length],
    ['Höchstens gleichzeitig', s.peak],
    ['Fehlgeschlagene Verbindungen', s.failed],
    ['Abgebrochene Verbindungen', s.lost],
    ['Anfragen ohne rechtzeitige Antwort', s.unanswered],
  ];
}

export const DIAG_COLUMNS = ['Relay', 'Verbunden', 'Antwortzeit', 'Events', 'Angenommen', 'Abgelehnt', 'Letztes Problem'];

/** One row per relay, in the order of DIAG_COLUMNS. */
export function diagRows(s: DiagState): string[][] {
  return Object.entries(s.relays).map(([url, r]) => [
    url,
    r.connected ? 'ja' : 'NEIN',
    r.answers ? `${Math.round(r.answerMs / r.answers)} ms` : '-',
    String(r.events),
    String(r.ok),
    String(r.rejected),
    r.problem,
  ]);
}

/** Everything as plain text, to copy and send. */
export function diagText(s: DiagState): string {
  return [
    DIAG_VERSION,
    ...diagOverview(s).map(([label, value]) => `${label}: ${value}`),
    DIAG_COLUMNS.join(' | '),
    ...diagRows(s).map((row) => row.join(' | ')),
    'Verlauf:',
    ...s.lines,
  ].join('\n');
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
    diagLine(`Verbindungstest ${size}: ${size - missing.length} gleichzeitig verbunden${missing.length ? `, nicht verbunden: ${missing.join(', ')}` : ''}`);

    await Promise.all(probes.map((p) => p.close()));
  }

  count((s) => (s.testing = false));
}
