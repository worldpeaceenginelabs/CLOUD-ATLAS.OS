// DIAG: temporary diagnosis of LIVE on real devices. To remove: delete this file and LiveDiag.svelte,
// and every line marked DIAG (liveRuntime.ts, nostr.ts, Orchestrator.svelte, App.svelte, TimeSync.ts).
import { writable, get } from 'svelte/store';

export const DIAG_VERSION = 'Diagnose 3';
const MAX_LINES = 60;

export interface RelayDiag {
  connected: boolean;
  /** EOSE on a LIVE subscription: the relay took the request. */
  eose: number;
  /** Events the LIVE subscriptions got from this relay. */
  events: number;
  ok: number;
  rejected: number;
  /** The last thing the relay complained about (OK false, CLOSED, NOTICE, AUTH). */
  problem: string;
}

export interface DiagState {
  /** Role, own key, session … — one line each, replaced when set again. */
  info: Record<string, string>;
  relays: Record<string, RelayDiag>;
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

const empty = (): DiagState => ({ info: {}, relays: {}, lines: [] });
export const liveDiag = writable<DiagState>(empty());

/** The validated time of the last diagClock(): the device clock is not read here. */
let time = '--:--:--';
const clockNow = () => time;
const short = (url: string) => url.replace(/^wss?:\/\//, '').replace(/\/$/, '');
const blank = (): RelayDiag => ({ connected: false, eose: 0, events: 0, ok: 0, rejected: 0, problem: '' });

function relay(state: DiagState, url: string): RelayDiag {
  return (state.relays[short(url)] ??= blank());
}

export function diagClock(unixSecs: number): void {
  time = new Date(unixSecs * 1000).toISOString().slice(11, 19);
  diagInfo('Zeit (UTC)', time);
}

export function diagReset(): void {
  liveDiag.set(empty());
}

export function diagInfo(key: string, value: string): void {
  liveDiag.update((s) => (s.info[key] === value ? s : { ...s, info: { ...s.info, [key]: value } }));
}

export function diagLine(text: string): void {
  liveDiag.update((s) => {
    // The same thing again (every heartbeat, every relay) is counted, not repeated.
    const last = s.lines[s.lines.length - 1];
    const match = last?.match(/^\S+ (.*?)(?: \((\d+)x\))?$/);
    if (match && match[1] === text) {
      return { ...s, lines: [...s.lines.slice(0, -1), `${clockNow()} ${text} (${Number(match[2] ?? 1) + 1}x)`] };
    }
    return { ...s, lines: [...s.lines, `${clockNow()} ${text}`].slice(-MAX_LINES) };
  });
}

export function diagConnected(urls: string[]): void {
  liveDiag.update((s) => {
    for (const r of Object.values(s.relays)) r.connected = false;
    for (const url of urls) relay(s, url).connected = true;
    return { ...s };
  });
}

/** A connection was made or lost (hook in nostr.ts). */
export function diagLink(url: string, up: boolean): void {
  diagLine(`${up ? 'Verbunden' : 'Verbindung weg'}: ${short(url)}`);
}

/** Every message a relay sends (hook in nostr.ts). */
export function diagFrame(url: string, data: unknown[]): void {
  if (!get(liveDiag).info.Rolle) return;
  const [type, a, b, c] = data;
  const live = typeof a === 'string' && a.startsWith('live-');
  liveDiag.update((s) => {
    const r = relay(s, url);
    if (type === 'EVENT' && live) r.events += 1;
    else if (type === 'EOSE' && live) r.eose += 1;
    else if (type === 'OK') {
      if (b === true) r.ok += 1;
      else {
        r.rejected += 1;
        r.problem = `abgelehnt: ${String(c)}`;
      }
    } else if (type === 'CLOSED') r.problem = `Abo geschlossen: ${String(b)}`;
    else if (type === 'NOTICE') r.problem = `Hinweis: ${String(a)}`;
    else if (type === 'AUTH') r.problem = 'verlangt Anmeldung (AUTH)';
    return { ...s };
  });
}

/** Everything as plain text, to copy and send. */
export function diagText(s: DiagState): string {
  return [
    DIAG_VERSION,
    ...Object.entries(s.info).map(([k, v]) => `${k}: ${v}`),
    'Relays (verbunden | Abo ok | Events | OK | abgelehnt):',
    ...Object.entries(s.relays).map(([url, r]) => `${url}: ${r.connected ? 'ja' : 'NEIN'} | ${r.eose} | ${r.events} | ${r.ok} | ${r.rejected}${r.problem ? ' | ' + r.problem : ''}`),
    'Verlauf:',
    ...s.lines,
  ].join('\n');
}
