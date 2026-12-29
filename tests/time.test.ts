import 'fake-indexeddb/auto';
import { test } from 'node:test';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { createPipeline } from '../src/orchestrator/ReceiveVerifyApply';
import { encode } from '../src/orchestrator/geohash';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createTimeSync, validateOffsets, parseDateHeader, TIME_SYNC_CACHE_MS, type TimeSource } from '../src/orchestrator/TimeSync';
import { validateEvent, liveExpiration, missionExpiration, MISSION_KIND, MISSION_GEOHASH_PRECISION } from '../src/orchestrator/SharedValidationRules';

const MIN = 60_000;

/** A fake world: the real server time, the device clock (maybe wrong), a stopwatch and our website's Date header. */
function world(opts: { serverMs: number; deviceOffsetMs?: number; reachable?: boolean[]; serverErrorMs?: number[]; siteOffsetMs?: number }) {
  let elapsed = 0;
  let asleep = 0;
  let fetches = 0;
  const reachable = opts.reachable ?? [true, true, true];
  const sources: TimeSource[] = reachable.map((_, i) => ({ name: `s${i}`, url: `http://s${i}`, parse: (b) => Number(b) }));
  const dev = { offset: opts.deviceOffsetMs ?? 0 };
  const real = () => opts.serverMs + elapsed + asleep;

  return {
    /** Time passes, seen by both clocks. */
    advance: (ms: number) => (elapsed += ms),
    /** The device sleeps: the stopwatch stands still, the device clock does not. */
    sleep: (ms: number) => (asleep += ms),
    setDeviceOffset: (ms: number) => (dev.offset = ms),
    fetches: () => fetches,
    sync: createTimeSync({
      sources,
      site: { name: 'site', url: '/', method: 'HEAD', parse: parseDateHeader },
      dateNow: () => real() + dev.offset,
      perfNow: () => elapsed,
      fetch: (async (url: string) => {
        fetches++;
        if (url === '/') {
          if (opts.siteOffsetMs === undefined) throw new Error('unreachable');
          const date = new Date(real() + opts.siteOffsetMs).toUTCString();
          return { ok: true, text: async () => '', headers: new Headers({ date }) };
        }
        const index = Number(url.slice('http://s'.length));
        if (!reachable[index]) throw new Error('unreachable');
        return { ok: true, text: async () => String(real() + (opts.serverErrorMs?.[index] ?? 0)) };
      }) as unknown as typeof fetch,
    }),
  };
}

const SERVER = Date.UTC(2026, 11, 9, 12, 0, 0);
const ONE = [true, false, false];

test('two servers agree: the server time is taken, even if the device clock is 5 minutes off', async () => {
  for (const dev of [-5 * MIN, 5 * MIN]) {
    const w = world({ serverMs: SERVER, deviceOffsetMs: dev });
    assert.equal(await w.sync.getNow(), SERVER / 1000);
  }
});

test('one server confirmed by the device clock (5 s): valid, further off: no time', async () => {
  assert.equal(await world({ serverMs: SERVER, deviceOffsetMs: 4000, reachable: ONE }).sync.getNow(), SERVER / 1000);
  assert.equal(await world({ serverMs: SERVER, deviceOffsetMs: 6000, reachable: ONE }).sync.getNow(), null);
});

test('one server confirmed by the website: valid with a wrong device clock, and the server time is taken', async () => {
  const w = world({ serverMs: SERVER, deviceOffsetMs: 5 * MIN, reachable: ONE, siteOffsetMs: -3000 });
  assert.equal(await w.sync.getNow(), SERVER / 1000);
});

test('website and device clock alone are not enough', async () => {
  const w = world({ serverMs: SERVER, reachable: [false, false, false], siteOffsetMs: 0 });
  assert.equal(await w.sync.getNow(), null);
});

test('a single server that nothing confirms does not count', async () => {
  const w = world({ serverMs: SERVER, serverErrorMs: [MIN, 0, 0], reachable: ONE, siteOffsetMs: 0 });
  assert.equal(await w.sync.getNow(), null);
});

test('validateOffsets: a time server and one other source within 5 s', () => {
  assert.equal(validateOffsets([30_000, 33_000], null), 30_000);
  assert.equal(validateOffsets([600_000, 30_000], 28_000), 30_000);
  assert.equal(validateOffsets([4000], null), 4000);
  assert.equal(validateOffsets([600_000, 3_600_000], 100_000), null);
  assert.equal(validateOffsets([], 0), null);
});

test('the clock runs one hour without a new fetch, then fetches again on request only', async () => {
  assert.equal(TIME_SYNC_CACHE_MS, 60 * MIN);
  const w = world({ serverMs: SERVER });
  await w.sync.getNow();
  const first = w.fetches();

  w.advance(59 * MIN);
  assert.equal(await w.sync.getNow(), SERVER / 1000 + 59 * 60);
  assert.equal(w.sync.cachedNow(), SERVER / 1000 + 59 * 60);
  assert.equal(w.fetches(), first, 'no fetch inside the hour');

  w.advance(MIN);
  assert.equal(w.sync.cachedNow(), null);
  assert.equal(w.fetches(), first, 'cachedNow never fetches');
  assert.equal(await w.sync.getNow(), SERVER / 1000 + 3600);
  assert.ok(w.fetches() > first);
});

test('after the device slept the time is fetched again', async () => {
  for (const slept of [10_000, 30 * MIN]) {
    const w = world({ serverMs: SERVER });
    await w.sync.getNow();
    const first = w.fetches();
    w.sleep(slept);
    assert.equal(w.sync.cachedNow(), null);
    assert.equal(await w.sync.getNow(), (SERVER + slept) / 1000);
    assert.ok(w.fetches() > first);
  }
});

test('a changed device clock never moves the time: it is fetched again', async () => {
  const w = world({ serverMs: SERVER });
  await w.sync.getNow();
  w.advance(MIN);
  w.setDeviceOffset(3 * 3600_000);
  assert.equal(await w.sync.getNow(), SERVER / 1000 + 60);
});

test('simultaneous requests share one fetch', async () => {
  const w = world({ serverMs: SERVER });
  await Promise.all([w.sync.getNow(), w.sync.getNow(), w.sync.getNow()]);
  assert.equal(w.fetches(), 4, 'three servers and the website asked once, not three times');
});

function liveEvent(createdAt: number, expiresAt: number) {
  return {
    id: 'a'.repeat(64),
    pubkey: 'b'.repeat(64),
    sig: 'c'.repeat(128),
    kind: 30079,
    created_at: createdAt,
    tags: [['d', 'req1'], ['t', 'need-ridehailing'], ['g', 'w3gv'], ['m', 'person:money:car'], ['expiration', String(expiresAt)]],
    content: JSON.stringify({ status: 'searching', categoryId: 'person', anypay: ['money'], vehicleIds: ['car'] }),
  } as any;
}

test('an expired LIVE claim is dropped, without a blacklist', () => {
  const created = 1_800_000_000;
  const expires = liveExpiration(created);
  const event = liveEvent(created, expires);

  const fresh = validateEvent(event, { nowSecs: created + 10 });
  assert.equal(fresh.ok, true);

  const late = validateEvent(event, { nowSecs: expires + 1 });
  assert.equal(late.ok, false);
  assert.equal((late as any).blacklist, false);

  const justInside = validateEvent(event, { nowSecs: expires });
  assert.equal(justInside.ok, true);
});

function mission(sk: Uint8Array, dTag: string, createdAt: number) {
  const event = finalizeEvent(
    {
      kind: MISSION_KIND,
      created_at: createdAt,
      tags: [['d', dTag], ['t', 'mission'], ['expiration', String(missionExpiration(createdAt))], ['g', encode(10, 106, MISSION_GEOHASH_PRECISION)]],
      content: JSON.stringify({ title: 't', description: 'd', lanes: {}, location: { kind: 'point', latitude: 10, longitude: 106 } }),
    },
    sk,
  );
  return JSON.stringify(event);
}

/** A receiver whose validated time is `now`, with no relays to ask back. */
const receiver = (now: number) => createPipeline({ getNow: async () => now, cachedNow: () => now, fetchAuthorEvents: async () => true, warn: () => {} });

test('the limit count compares only the stamps of the sender: a receiver that is behind blocks nobody', async () => {
  const T = 1_800_000_000;
  const ttl = missionExpiration(0);
  for (const behind of [0, 4, 600]) {
    const sk = generateSecretKey();
    const pipeline = receiver(T + 1 - behind);
    // The first of three has run out for the sender one second before he publishes the fourth.
    for (const [d, at] of [['a', T - ttl], ['b', T - 100], ['c', T - 100], ['d', T + 1]] as const) {
      await pipeline.ingest(mission(sk, `${d}-${behind}`, at));
      await pipeline.idle();
    }
    assert.equal(pipeline.isBlacklisted(getPublicKey(sk)), false, `${behind} s behind`);
  }
});

test('four active at the same time are still a violation', async () => {
  const T = 1_800_000_000;
  const sk = generateSecretKey();
  const pipeline = receiver(T);
  for (let i = 0; i < 4; i++) {
    await pipeline.ingest(mission(sk, `x${i}`, T - 50 + i));
    await pipeline.idle();
  }
  assert.equal(pipeline.isBlacklisted(getPublicKey(sk)), true);
});

test('a pubkey the person blocks is dropped with everything held of it; without a time nothing happens', async () => {
  const T = 1_800_000_000;
  const sk = generateSecretKey();
  const pubkey = getPublicKey(sk);
  const pipeline = receiver(T);
  await pipeline.ingest(mission(sk, 'held', T - 10));

  const offline = createPipeline({ getNow: async () => null, cachedNow: () => null });
  assert.equal(await offline.block(pubkey), false);

  assert.equal(await pipeline.block(pubkey), true);
  assert.deepEqual((await pipeline.activeEntities(pubkey)).mission, []);
  const next = await pipeline.ingest(mission(sk, 'later', T));
  assert.equal((next as any).reason, 'pubkey is blacklisted');
});

test('guard: the device clock is read only in TimeSync.ts', () => {
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (name === 'prototype files') continue;
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|svelte)$/.test(name) && !path.endsWith('TimeSync.ts')) {
        const text = readFileSync(path, 'utf8');
        if (/Date\.now\(|new Date\(\s*\)/.test(text)) offenders.push(path);
      }
    }
  };
  walk(join(import.meta.dirname, "..", "src"));
  assert.deepEqual(offenders, []);
});
