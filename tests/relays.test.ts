// The relay list and its use (relayList.ts, relays.ts). The 243 relays of update/relays.json all lead to one test
// relay (the path is the address); single ones are made to reject or to be unreachable.
import 'fake-indexeddb/auto';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import startList from '../update/relays.json';
import { startRelay } from './live/relay.mjs';
import { NostrClient, generateKeypair } from '../src/nostr';
import { createRelays, type RelayEntry } from '../src/orchestrator/relays';
import {
  HALVES, RELAY_PAUSE_SECS, SECTIONS, isRemoved, mainDomainOf, relayUrlOf, struck, type Relay,
} from '../src/orchestrator/relayList';
import { getNow } from '../src/orchestrator/TimeSync';
import { getDb, STORE_RELAYS } from '../src/orchestrator/appDb';

const list = startList as unknown as Array<[string, number, number]>;
const place = new Map(list.map(([url, section, half]) => [url, { section, half }]));
const g = globalThis as any;

let relay: Awaited<ReturnType<typeof startRelay>>;
/** Addresses nothing can be connected to. */
let dead: (url: string) => boolean = () => false;

before(async () => {
  relay = await startRelay();
  g.WebSocket = class extends WebSocket {
    constructor(url: string) {
      super(dead(url) ? 'ws://127.0.0.1:1' : `ws://127.0.0.1:${relay.port}/${encodeURIComponent(url)}`);
    }
  };
  g.fetch = async (url: string) => {
    const now = Date.now();
    const body = String(url).includes('1.1.1.1')
      ? `fl=1\nts=${(now / 1000).toFixed(3)}\n`
      : String(url).includes('timeapi.io')
        ? JSON.stringify({ dateTime: new Date(now).toISOString().replace('Z', '') })
        : JSON.stringify({ timestamp: Math.floor(now / 1000) });
    return { ok: true, status: 200, text: async () => body };
  };
  await getNow();
});

after(() => relay.close());

beforeEach(async () => {
  dead = () => false;
  relay.faults.handle = () => 'ok';
  // What the test before still has to write is written first.
  await new Promise((r) => setTimeout(r, 300));
  await (await getDb()).clear(STORE_RELAYS);
});

async function app() {
  const client = new NostrClient(generateKeypair().secretKey);
  let entries: RelayEntry[] = [];
  const relays = createRelays({ client, ingest: async () => [], blocked: () => [], onList: (l) => (entries = l) });
  await relays.load();
  const wroteTo: string[] = [];
  client.onSend = (url, message) => void (message[0] === 'EVENT' && wroteTo.push(url));
  const entry = (n = 1) => client.signReplaceable({ dTag: 'entry', content: String(n), createdAt: 1_800_000_000 + n });
  const struckOnes = async () => {
    await new Promise((r) => setTimeout(r, 100));
    return entries.filter((r) => r.strikes > 0).map((r) => r.url);
  };
  return { client, relays, wroteTo, entry, struckOnes, done: () => (relays.stop(), client.disconnect()) };
}

const places = (urls: string[]) => urls.map((u) => `${place.get(u)!.section}/${place.get(u)!.half}`).sort();
const everyPlace = Array.from({ length: SECTIONS * HALVES }, (_, i) => `${Math.floor(i / HALVES)}/${i % HALVES}`).sort();

test('the start list: every address in its written form, one per main domain, every section has both halves', () => {
  assert.equal(list.length, 243);
  for (const [url] of list) assert.equal(relayUrlOf(url), url);
  assert.equal(new Set(list.map(([url]) => mainDomainOf(url))).size, list.length);
  assert.deepEqual([...new Set(list.map(([, s, h]) => `${s}/${h}`))].sort(), everyPlace);
});

test('only public wss addresses are relays', () => {
  assert.equal(relayUrlOf(' Relay.Example.com/ '), 'wss://relay.example.com');
  assert.equal(relayUrlOf('wss://relay.example.com:4848/nostr/'), 'wss://relay.example.com:4848/nostr');
  for (const bad of ['ws://relay.example.com', 'https://example.com', 'wss://localhost', 'wss://192.168.0.2', 'wss://x.onion', 'wss://a.local', 'wss://u:p@example.com', 'wss://example.com?a=1', '']) {
    assert.equal(relayUrlOf(bad), null, bad);
  }
});

test('an error pauses a relay, the third removes it; while it pauses no further one counts', () => {
  let r: Relay = { url: 'wss://a.example.com', section: 0, half: 0, strikes: 0, errorAt: 0, sendAt: null };
  r = struck(r, 1000);
  assert.equal(struck(r, 1001), r);
  r = struck(r, 1000 + RELAY_PAUSE_SECS);
  assert.equal(isRemoved(r), false);
  r = struck(r, 1000 + 2 * RELAY_PAUSE_SECS);
  assert.equal(isRemoved(r), true);
});

test('an entry goes to one relay of each half of every section, a change to the same ones', async () => {
  const a = await app();
  assert.ok(await a.relays.publish(a.entry(1)));
  await new Promise((r) => setTimeout(r, 500));
  const first = [...a.wroteTo].sort();
  assert.deepEqual(places(first), everyPlace);
  a.wroteTo.length = 0;
  assert.ok(await a.relays.publish(a.entry(2)));
  await new Promise((r) => setTimeout(r, 500));
  assert.deepEqual([...a.wroteTo].sort(), first);
  a.done();
});

test('a relay that fails is replaced by another of its section and gets a strike', async () => {
  const a = await app();
  let failing = '';
  relay.faults.handle = (url: string) => {
    failing ||= url;
    return url === failing ? 'reject' : 'ok';
  };
  assert.ok(await a.relays.publish(a.entry()));
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(new Set(a.wroteTo).size, SECTIONS * HALVES + 1);
  assert.deepEqual(await a.struckOnes(), [failing]);
  a.done();
});

test('saved only once every section has said OK', async () => {
  const a = await app();
  relay.faults.handle = (url: string) => (place.get(url)!.section === 3 ? 'reject' : 'ok');
  assert.equal(await a.relays.publish(a.entry()), null);
  a.done();
});

test('without any relay reachable it gives up when every place has failed once, and counts no errors', async () => {
  const a = await app();
  dead = () => true;
  const tried = new Set<string>();
  a.client.onLink = (url) => void tried.add(url);
  assert.equal(await a.relays.publish(a.entry()), null);
  // The places that fail early have their second relay under way by then; none gets a third.
  assert.ok(tried.size <= 2 * SECTIONS * HALVES, String(tried.size));
  assert.deepEqual(await a.struckOnes(), []);
  a.done();
});

test('a question goes to all relays of a section; one that is missing leaves it incomplete and gets a strike', async () => {
  const a = await app();
  const urls = a.relays.ofSection(2);
  assert.deepEqual([...urls].sort(), list.filter(([, s]) => s === 2).map(([u]) => u).sort());
  dead = (url) => url === urls[0];
  const asked = await a.relays.ask(urls, async (line) => ({ answered: (await line.request({ kinds: [1] })).complete, value: line.url }));
  assert.equal(asked.complete, false);
  assert.equal(asked.reached, true);
  assert.equal(asked.values.length, urls.length - 1);
  assert.deepEqual(await a.struckOnes(), [urls[0]]);
  assert.ok(!a.relays.ofSection(2).includes(urls[0]), 'paused');
  a.done();
});

test('a new relay is tested and taken in; one per main domain', async () => {
  const a = await app();
  assert.equal(await a.relays.add('relay.somewhere-new.net'), 'added');
  assert.equal(await a.relays.add('wss://other.somewhere-new.net'), 'known');
  assert.equal(await a.relays.add('http://relay.example.org'), 'invalid');
  dead = (url) => url.includes('gone.net');
  assert.equal(await a.relays.add('relay.gone.net'), 'unreachable');
  relay.faults.handle = () => 'reject';
  assert.equal(await a.relays.add('relay.closed-club.net'), 'write');
  assert.ok(a.relays.usable().includes('wss://relay.somewhere-new.net'));
  a.done();
});
