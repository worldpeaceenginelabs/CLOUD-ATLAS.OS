import 'fake-indexeddb/auto';
import { test } from 'node:test';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { createPipeline } from '../src/orchestrator/ReceiveVerifyApply';
import { encode } from '../src/orchestrator/geohash';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createTimeSync, validateOffsets, parseDateHeader, TIME_SYNC_CACHE_MS, type TimeSource } from '../src/orchestrator/TimeSync';
import {
  validateEvent, liveExpiration, missionExpiration, missingFields, missingMissionFields, listingModelOf, offerSearchValues, fieldProblem, LINK_IN_TEXT,
  slotIds, freeSlot, LABEL, LISTING_KIND, MISSION_KIND, MISSION_GEOHASH_PRECISION, LIVE_KIND, BEACON_KIND, BEACON_TTL_SECS,
} from '../src/orchestrator/SharedValidationRules';
import { detailsFor } from '../src/hexmenu/domains';
import { slotQueries } from '../src/orchestrator/tombstoneCheck';
import { blacklistText, diagBlocked, diagDiscarded, diagRefresh } from '../src/live/liveDiag';
import { getDb, STORE_BLACKLIST } from '../src/orchestrator/appDb';

const MIN = 60_000;

/** The `t` tags a signed event carries for `value`: the value with the label, and the label itself. */
const typed = (value: string) => [['t', `${value}-${LABEL}`], ['t', LABEL]];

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
    tags: [['d', 'req1'], ...typed('need-ridehailing'), ['g', 'w3gv'], ['m', 'person:money:car'], ['expiration', String(expiresAt)]],
    content: JSON.stringify({ status: 'searching', categoryId: 'person', anypay: ['money'], vehicle: 'car', price: 63000, currency: 'VND' }),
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
      tags: [['d', dTag], ...typed('mission'), ['expiration', String(missionExpiration(createdAt))], ['g', encode(10, 106, MISSION_GEOHASH_PRECISION)]],
      content: JSON.stringify({ title: 't', description: 'd', lanes: { brainstorming: 'https://example.org' }, location: { kind: 'point', latitude: 10, longitude: 106 }, uid: crypto.randomUUID() }),
    },
    sk,
  );
  return JSON.stringify(event);
}

test('diagnosis: it keeps the reason of a block and the event itself; the app keeps neither', async () => {
  const T = 1_800_000_000;
  const sk = generateSecretKey();
  const pubkey = getPublicKey(sk);
  const pipeline = createPipeline({ getNow: async () => T, cachedNow: () => T, warn: () => {}, onBlacklisted: diagBlocked });
  // A mission without its required fields breaks a rule.
  const event = finalizeEvent(
    { kind: MISSION_KIND, created_at: T, tags: [['d', 'mission-0'], ...typed('mission'), ['expiration', String(missionExpiration(T))]], content: '{}' },
    sk,
  );
  const result = await pipeline.ingest(JSON.stringify(event));
  assert.equal(result.status, 'rejected');
  diagDiscarded({ raw: JSON.stringify(event) }, result as any);

  const other = getPublicKey(generateSecretKey());
  await pipeline.block(other);

  const { data } = await diagRefresh();
  const text = blacklistText(data);
  assert.ok(text.includes(`${pubkey}\nfrom: Missions\nreason: ${(result as any).reason}`));
  assert.ok(text.includes(`event: ${JSON.stringify(JSON.parse(JSON.stringify(event)))}`));
  assert.ok(text.includes(`${other}\nfrom: -\nreason: blocked by the user`));
  assert.match(text, /  by you: 1/);

  const record = (await (await getDb()).get<object>(STORE_BLACKLIST, pubkey))!;
  assert.deepEqual(Object.keys(record).sort(), ['at', 'expiresAt', 'pubkey']);
});

test('label: an event without it is discarded unverified, and only labelled t values count', async () => {
  const T = 1_800_000_000;
  const sk = generateSecretKey();
  let verified = 0;
  const pipeline = createPipeline({ getNow: async () => T, cachedNow: () => T, warn: () => {}, verifySignature: () => (verified++, true) });
  const tags = (t: string[][]) => [['d', 'mission-0'], ...t, ['expiration', String(missionExpiration(T))]];
  const sign = (t: string[][]) => finalizeEvent({ kind: MISSION_KIND, created_at: T, tags: tags(t), content: '{}' }, sk);

  for (const foreign of [[], [['t', 'mission']], [['t', `mission-${LABEL}`]]]) {
    const result = await pipeline.ingest(sign(foreign));
    assert.deepEqual([result.status, (result as any).stage, (result as any).reason], ['rejected', 'receive', 'no label']);
  }
  assert.equal(verified, 0);

  // A value without the suffix says nothing: this is a mission without its mark.
  const bare = validateEvent(sign([['t', 'mission'], ['t', LABEL]]), { nowSecs: T });
  assert.equal((bare as any).reason, 'mission t tag is not exactly "mission"');
});

test('LIVE: the list of a ride keeps a second copy out, and the next ride sees the event again', async () => {
  const T = 1_800_000_000;
  const event = finalizeEvent(
    {
      kind: LIVE_KIND,
      created_at: T,
      tags: [['d', 'req1'], ...typed('need-ridehailing'), ['g', 'w3gv'], ['m', 'person:money:car'], ['expiration', String(liveExpiration(T))]],
      content: JSON.stringify({ status: 'searching', categoryId: 'person', anypay: ['money'], vehicle: 'car', price: 63000, currency: 'VND' }),
    },
    generateSecretKey(),
  );
  const pipeline = receiver(T);
  const ride = new Set<string>();
  const status = async (seen: Set<string>) => (await pipeline.ingestMany([{ raw: event }], seen))[0].status;

  assert.equal(await status(ride), 'live');
  assert.equal(await status(ride), 'known');
  assert.equal(await status(new Set()), 'live');
});

/** A receiver whose validated time is `now`, with no relays to ask back. */
test('a beacon only says where: passed on; a faulty one is dropped unverified and nobody is blocked for it', async () => {
  const T = 1_800_000_000;
  const sk = generateSecretKey();
  let verified = 0;
  const pipeline = createPipeline({ getNow: async () => T, cachedNow: () => T, warn: () => {}, verifySignature: () => (verified++, true) });
  const beacon = (cell: string, more: string[][] = [], content = '') =>
    finalizeEvent(
      { kind: BEACON_KIND, created_at: T, tags: [['d', 'BEACON'], ['g', cell], ['t', LABEL], ['expiration', String(T + BEACON_TTL_SECS)], ...more], content },
      sk,
    );

  assert.deepEqual(await pipeline.ingest(beacon('s000')), { status: 'beacon', pubkey: getPublicKey(sk), geohash: 's000', createdAt: T });

  verified = 0;
  for (const faulty of [beacon('s0000'), beacon('s000', [['x', 'y']]), beacon('s000', [['t', `x-${LABEL}`]]), beacon('s000', [], 'hello')]) {
    const result = await pipeline.ingest(faulty);
    assert.deepEqual([result.status, (result as any).stage], ['rejected', 'receive']);
  }
  assert.equal(verified, 0);
  assert.equal((await pipeline.ingest(beacon('s001'))).status, 'beacon', 'the author is not blocked');
});

const receiver = (now: number) => createPipeline({ getNow: async () => now, cachedNow: () => now, warn: () => {} });

test('a pubkey the person blocks is dropped with everything held of it; without a time nothing happens', async () => {
  const T = 1_800_000_000;
  const sk = generateSecretKey();
  const pubkey = getPublicKey(sk);
  const pipeline = receiver(T);
  await pipeline.ingest(mission(sk, 'mission-0', T - 10));

  const offline = createPipeline({ getNow: async () => null, cachedNow: () => null });
  assert.equal(await offline.block(pubkey), false);

  assert.equal(await pipeline.block(pubkey), true);
  assert.equal(await pipeline.latestStamp(MISSION_KIND, pubkey, 'mission-0'), undefined);
  const next = await pipeline.ingest(mission(sk, 'mission-1', T));
  assert.equal((next as any).reason, 'pubkey is blacklisted');
});

// ─── Fixed slots and required fields: one check for the forms and the receiver ───

const T0 = Date.UTC(2027, 0, 10, 12, 0, 0) / 1000;
const UID_A = '11111111-1111-4111-8111-111111111111';
const PLACE = { geometry: 'point', point: { latitude: 10.3158, longitude: 123.8855 } };

const modelOf = (domain: string, model: string) => listingModelOf(domain, model)!;
const categoryOf = (domain: string, model: string) => detailsFor(modelOf(domain, model), 'offer').category!.options[0].id;

/** A valid listing of Meal Sharing (it has a date), signed by `sk`. */
function listing(sk: Uint8Array, over: { dTag?: string; content?: Record<string, unknown>; createdAt?: number; expiresAt?: number } = {}) {
  const createdAt = over.createdAt ?? T0;
  const content: Record<string, unknown> = {
    title: 'Dinner', description: 'Soup', contact: 'https://t.me/me', categoryId: categoryOf('food', 'meal_sharing'), anypay: ['share', 'swap'],
    date: '2027-01-11T18:00:00+07:00', timeZone: 'Asia/Ho_Chi_Minh', interactionMode: 'in_person', location: PLACE, uid: UID_A, ...over.content,
  };
  const g5 = encode(PLACE.point.latitude, PLACE.point.longitude, 5);
  const expiresAt = over.expiresAt ?? Math.floor(Date.parse('2027-01-11T18:00:00+07:00') / 1000);
  return finalizeEvent({
    kind: LISTING_KIND,
    created_at: createdAt,
    tags: [
      ['d', over.dTag ?? 'listing-0'], ['domain', 'food'], ['model', 'meal_sharing'], ['expiration', String(expiresAt)],
      ...offerSearchValues(content).map((v) => ['m', v]), ...typed('listing-meal_sharing'), ['g', g5], ['g', g5.slice(0, 4)],
    ],
    content: JSON.stringify(content),
  }, sk);
}

const judged = (event: ReturnType<typeof listing>) => validateEvent(event, { nowSecs: T0 + 10 });

test('slots: listing-0 … listing-9 and mission-0 … mission-2, the first free one is taken', () => {
  assert.equal(slotIds('listing').length, 10);
  assert.deepEqual(slotIds('mission'), ['mission-0', 'mission-1', 'mission-2']);
  assert.equal(freeSlot('mission', new Set()), 'mission-0');
  assert.equal(freeSlot('mission', new Set(['mission-0', 'mission-2'])), 'mission-1');
  assert.equal(freeSlot('mission', new Set(slotIds('mission'))), null);
});

test('a listing on a slot with every field is valid; another d tag or a missing random number is a violation', () => {
  const sk = generateSecretKey();
  assert.equal(judged(listing(sk)).ok, true);
  assert.equal(judged(listing(sk, { dTag: 'listing-9' })).ok, true);
  for (const over of [{ dTag: 'listing-10' }, { dTag: 'listing-x' }, { content: { uid: 'x' } }]) {
    const verdict = judged(listing(sk, over));
    assert.equal(verdict.ok, false, JSON.stringify(over));
    assert.equal((verdict as any).blacklist, true);
  }
});

test('every field of the form is required: a listing that lacks one is a violation', () => {
  const sk = generateSecretKey();
  for (const field of ['title', 'description', 'contact', 'categoryId', 'anypay', 'date']) {
    const verdict = judged(listing(sk, { content: { [field]: field === 'anypay' ? [] : '' }, expiresAt: T0 + 3 * 86400 }));
    assert.equal(verdict.ok, false, field);
    assert.equal((verdict as any).blacklist, true, field);
    assert.match((verdict as any).reason, /field missing or not accepted/, field);
  }
});

test('Meal Sharing runs out at its date, three days ahead at most', () => {
  const sk = generateSecretKey();
  const at = Math.floor(Date.parse('2027-01-11T18:00:00+07:00') / 1000);
  assert.equal(judged(listing(sk, { expiresAt: at })).ok, true);
  assert.equal(judged(listing(sk, { expiresAt: T0 + 3 * 86400 })).ok, false);
  assert.equal(judged(listing(sk, { content: { date: '2027-01-20T18:00:00+07:00' } })).ok, false);
});

test('a search can leave the date open, an offer cannot', () => {
  const model = modelOf('food', 'meal_sharing');
  const values = { categoryId: categoryOf('food', 'meal_sharing'), title: 't', description: 'd', contact: 'https://t.me/me' };
  assert.ok(!missingFields(model, 'search', values, PLACE, ['share']).includes('date'));
  assert.ok(missingFields(model, 'offer', values, PLACE, ['share']).includes('date'));
});

test('a mission area with its south above its north is refused', () => {
  const sk = generateSecretKey();
  const T = 1_900_000_000;
  const area = (south: number, north: number) => finalizeEvent({
    kind: MISSION_KIND,
    created_at: T,
    tags: [['d', 'mission-0'], ...typed('mission'), ['expiration', String(missionExpiration(T))]],
    content: JSON.stringify({
      uid: crypto.randomUUID(), title: 't', description: 'd', lanes: { brainstorming: 'https://example.org' },
      location: { kind: 'area', west: 10, south, east: 11, north },
    }),
  }, sk);

  assert.equal(validateEvent(area(19, 20), { nowSecs: T }).ok, true);
  assert.equal((validateEvent(area(20, 19), { nowSecs: T }) as any).reason, 'mission area location has its south above its north');
});

test('a mission needs title, description, brainstorming link and location', () => {
  const full = { title: 't', description: 'd', lanes: { brainstorming: 'https://example.org' }, location: { kind: 'point' } };
  assert.deepEqual(missingMissionFields(full), []);
  assert.deepEqual(missingMissionFields({ title: ' ', description: '', lanes: { brainstorming: '' }, location: null }), ['title', 'description', 'brainstorming', 'location']);
});

test('a slot holds the newest event only; its tombstone and the entry before it share the slot', async () => {
  const sk = generateSecretKey();
  const pubkey = getPublicKey(sk);
  const pipeline = receiver(T0 + 60);
  await pipeline.ingest(JSON.stringify(listing(sk)));
  assert.equal(await pipeline.latestStamp(LISTING_KIND, pubkey, 'listing-0'), T0);
  const other = await pipeline.ingest(JSON.stringify(listing(sk, { createdAt: T0 + 5, content: { uid: '22222222-2222-4222-8222-222222222222', title: 'Lunch' } })));
  assert.equal((other as any).status, 'stored');
  assert.equal(await pipeline.latestStamp(LISTING_KIND, pubkey, 'listing-0'), T0 + 5);
});

test('a slot question: one filter per slot number, in packets of 100 entries', () => {
  const keys = Array.from({ length: 150 }, (_, i) => ({ author: `a${i}`, dTag: `listing-${i % 10}` }));
  const queries = slotQueries(keys, LISTING_KIND, T0);
  assert.equal(queries.length, 2);
  assert.ok(queries.every((filters) => filters.length <= 10));
  assert.equal(queries[0].reduce((n, f) => n + f.authors!.length, 0), 100);
  assert.ok(queries.flat().every((f) => (f['#d'] as string[]).length === 1 && f.since === T0));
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

test('a typed title, description or link is accepted only within its rule', () => {
  assert.equal(fieldProblem('title', 'Dinner 👨‍👩‍👧 at 7'), null);
  assert.equal(fieldProblem('description', 'Soup\nand bread\tfor all'), null);
  assert.equal(fieldProblem('link', ' https://t.me/me '), null);
  assert.equal(fieldProblem('title', 'x'.repeat(101)), 'Too long (max. 100 characters)');
  assert.equal(fieldProblem('title', 'two\nlines'), 'Contains invisible characters');
  assert.equal(fieldProblem('description', 'abc \u202e cba'), 'Contains invisible characters');
  for (const link of ['@me', 'http://example.org', 'javascript:alert(1)', 'https://', 'https://a b']) {
    assert.equal(fieldProblem('link', link), 'Enter a full link starting with https://', link);
  }
  assert.deepEqual(missingMissionFields({ title: 't', description: 'd', lanes: { brainstorming: 'https://example.org', petition: 'soon' }, location: {} }), ['lane']);
  const links = (text: string) => text.split(LINK_IN_TEXT).filter((_, i) => i % 2);
  assert.deepEqual(links('Join https://t.me/x, or https://wa.me/1. Not https:// alone.'), ['https://t.me/x', 'https://wa.me/1']);
  assert.deepEqual(links('(see https://en.wikipedia.org/wiki/Mercury_(planet))'), ['https://en.wikipedia.org/wiki/Mercury_(planet)']);
});
