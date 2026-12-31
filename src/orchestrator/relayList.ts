/**
 * relayList.ts — The rules of the relay list: what a relay address is, which section and half a relay belongs to,
 * which relays carry an entry, which are asked, and which may be used at all. Pure: no network, no storage, no
 * clock. The list the app starts with is update/relays.json; what has happened since is kept by relays.ts.
 *
 * THE DISTRIBUTION
 * The relays are divided into SECTIONS sections of two halves. An entry (listing, mission, tombstone, relay event,
 * LIVE claim before the match) is written to one relay of each half of every section, so every single section holds
 * all of them. A question therefore goes to all relays of one section, picked at random.
 */

export const SECTIONS = 10;
export const HALVES = 2;
/** A question is put to further sections, and a silent relay tried again, for this long. */
export const RELAY_PATIENCE_MS = 60_000;
/** Between two attempts at a relay that did not answer. */
export const RELAY_RETRY_PAUSE_MS = 5000;
/** A silent relay is compared with this many relays of other sections. */
export const RELAY_WITNESSES = 3;
/** A relay with a counted error is not used for this long. */
export const RELAY_PAUSE_SECS = 24 * 3600;
/** With this many counted errors in a row a relay is removed. */
export const RELAY_MAX_STRIKES = 3;
/** The positions and the end of a LIVE match go over this many relays. */
export const MATCH_RELAYS = 3;
/** A relay event that is missing is sent at a random time within this span, so that not every device sends it. */
export const RELAY_SEND_SPREAD_SECS = 30 * 60;

export interface RelayPlace {
  section: number;
  half: number;
}

export interface Relay extends RelayPlace {
  url: string;
  /** Errors in a row; 0 after a success, RELAY_MAX_STRIKES: removed. */
  strikes: number;
  /** Unix seconds of the newest counted error. */
  errorAt: number;
  /** Unix seconds at which a relay event for it is due, or null. */
  sendAt: number | null;
}

/** Endings under which every name is somebody else's, so the main domain has three parts. */
const TWO_PART_ENDINGS = new Set(['co.za', 'co.uk', 'com.br', 'eti.br', 'dev.br', 'or.th', 'ac.th', 'my.id']);
/** Names that only work inside one device or network. */
const LOCAL_ENDINGS = ['local', 'localhost', 'onion', 'internal', 'lan', 'home', 'arpa', 'test', 'invalid'];

/**
 * The one written form of a public relay address: `wss://host[:port][/path]`, or null. A missing `wss://` is added.
 * IP addresses are not taken: a relay counts by its main domain.
 */
export function relayUrlOf(input: string): string | null {
  const text = input.trim();
  let url: URL;

  try {
    url = new URL(text.includes('://') ? text : `wss://${text}`);
  } catch {
    return null;
  }

  if (url.protocol !== 'wss:' || url.username || url.password || url.search || url.hash) return null;

  const labels = url.hostname.split('.');
  const ending = labels[labels.length - 1];
  if (labels.length < 2 || labels.some((l) => !/^[a-z0-9_-]+$/.test(l))) return null;
  if (/^\d+$/.test(ending) || LOCAL_ENDINGS.includes(ending)) return null;

  return `wss://${url.host}${url.pathname.replace(/\/+$/, '')}`;
}

/** The main domain of a relay address: one relay per main domain. */
export function mainDomainOf(url: string): string {
  const labels = new URL(url).hostname.split('.');
  const parts = TWO_PART_ENDINGS.has(labels.slice(-2).join('.')) ? 3 : 2;
  return labels.slice(-parts).join('.');
}

export async function sha256(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

/** The place of a relay the app did not start with: from the SHA-256 of its main domain. */
export async function placeOf(url: string): Promise<RelayPlace> {
  const hash = await sha256(mainDomainOf(url));
  return { section: hash[0] % SECTIONS, half: hash[1] % HALVES };
}

export const isRemoved = (relay: Pick<Relay, 'strikes'>): boolean => relay.strikes >= RELAY_MAX_STRIKES;

export const isPaused = (relay: Pick<Relay, 'strikes' | 'errorAt'>, now: number): boolean => relay.strikes > 0 && now < relay.errorAt + RELAY_PAUSE_SECS;

export type Usable = (relay: Relay) => boolean;

/** Everything that is asked: all usable relays of one section. */
export function sectionRelays(relays: readonly Relay[], section: number, usable: Usable): string[] {
  return relays.filter((r) => r.section === section && usable(r)).map((r) => r.url);
}

/** A section with a usable relay, picked at random (`random` in [0, 1)). */
export function randomSection(relays: readonly Relay[], usable: Usable, random: number): number {
  const sections = [...new Set(relays.filter(usable).map((r) => r.section))].sort((a, b) => a - b);
  return sections.length ? sections[Math.floor(random * sections.length)] : 0;
}

/** The sections with a usable relay in the order they are asked: `first`, then the ones after it. */
export function sectionOrder(relays: readonly Relay[], usable: Usable, first: number): number[] {
  return Array.from({ length: SECTIONS }, (_, i) => (first + i) % SECTIONS).filter((s) => sectionRelays(relays, s, usable).length);
}

/** Usable relays of other sections than the one of `url`, each of its own section (`random` returns [0, 1)). */
export function witnessesOf(relays: readonly Relay[], url: string, usable: Usable, random: () => number): string[] {
  const own = relays.find((r) => r.url === url)?.section;
  const sections = [...new Set(relays.filter(usable).map((r) => r.section))].filter((s) => s !== own);
  const picked: string[] = [];

  while (picked.length < RELAY_WITNESSES && sections.length) {
    const [section] = sections.splice(Math.floor(random() * sections.length), 1);
    const urls = sectionRelays(relays, section, usable);
    picked.push(urls[Math.floor(random() * urls.length)]);
  }

  return picked;
}

/**
 * Which relays carry the entry of one author and `d` tag: per section and half the usable relays in the order they
 * take it. The first one does; if it fails, the next steps in. The order comes from a hash of author, `d` tag and
 * relay, so changes and deletions of an entry go to the same relays, and a relay that comes or goes moves nothing
 * else.
 */
export async function carriers(relays: readonly Relay[], author: string, dTag: string, usable: Usable): Promise<string[][][]> {
  const ranked = await Promise.all(
    relays.filter(usable).map(async (r) => ({ ...r, rank: [...(await sha256(`${author}:${dTag}:${r.url}`)).slice(0, 8)].join('.') })),
  );
  ranked.sort((a, b) => (a.rank < b.rank ? -1 : 1));

  return Array.from({ length: SECTIONS }, (_, section) =>
    Array.from({ length: HALVES }, (_, half) => ranked.filter((r) => r.section === section && r.half === half).map((r) => r.url)),
  );
}

/** The relays of one match: MATCH_RELAYS of the connected ones, picked at random (`random` gives numbers in [0, 1)). */
export function matchRelaysOf(connected: readonly string[], random: () => number): string[] {
  const rest = [...connected];
  const picked: string[] = [];
  while (rest.length && picked.length < MATCH_RELAYS) picked.push(...rest.splice(Math.floor(random() * rest.length), 1));
  return picked;
}

/** After a failed use: one more error, unless it is pausing already (then nothing new was learned). */
export function struck<R extends Relay>(relay: R, now: number): R {
  return isPaused(relay, now) ? relay : { ...relay, strikes: relay.strikes + 1, errorAt: now };
}
