import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createTimeSync, validateOffsets, TIME_SYNC_CACHE_MS, type TimeSource } from '../src/orchestrator/TimeSync';
import { validateEvent, liveExpiration } from '../src/orchestrator/SharedValidationRules';

const MIN = 60_000;

/** A fake world: the real server time, the device clock (maybe wrong) and a stopwatch. */
function world(opts: { serverMs: number; deviceOffsetMs?: number; reachable?: boolean[] }) {
  let elapsed = 0;
  let fetches = 0;
  const reachable = opts.reachable ?? [true, true, true];
  const sources: TimeSource[] = reachable.map((_, i) => ({ name: `s${i}`, url: `http://s${i}`, parse: (b) => Number(b) }));
  const dev = { offset: opts.deviceOffsetMs ?? 0 };

  return {
    advance: (ms: number) => (elapsed += ms),
    setDeviceOffset: (ms: number) => (dev.offset = ms),
    fetches: () => fetches,
    sync: createTimeSync({
      sources,
      dateNow: () => opts.serverMs + elapsed + dev.offset,
      perfNow: () => elapsed,
      fetch: (async (url: string) => {
        fetches++;
        const index = Number(String(url).slice('http://s'.length));
        if (!reachable[index]) throw new Error('unreachable');
        return { ok: true, text: async () => String(opts.serverMs + elapsed) };
      }) as unknown as typeof fetch,
    }),
  };
}

const SERVER = Date.UTC(2026, 11, 9, 12, 0, 0);

test('two servers agree: the server time is taken, even if the device clock is 5 minutes off', async () => {
  for (const dev of [-5 * MIN, 5 * MIN]) {
    const w = world({ serverMs: SERVER, deviceOffsetMs: dev });
    assert.equal(await w.sync.getNow(), SERVER / 1000);
  }
});

test('one server only, device clock within 2 minutes: valid', async () => {
  const w = world({ serverMs: SERVER, deviceOffsetMs: MIN, reachable: [true, false, false] });
  assert.equal(await w.sync.getNow(), SERVER / 1000);
});

test('one server only, device clock 5 minutes off: no time', async () => {
  const w = world({ serverMs: SERVER, deviceOffsetMs: 5 * MIN, reachable: [true, false, false] });
  assert.equal(await w.sync.getNow(), null);
});

test('no server reachable: no time', async () => {
  const w = world({ serverMs: SERVER, reachable: [false, false, false] });
  assert.equal(await w.sync.getNow(), null);
});

test('validateOffsets: disagreeing servers, one near the device clock', () => {
  assert.equal(validateOffsets([30_000, 3_600_000]), 30_000);
  assert.equal(validateOffsets([600_000, 3_600_000]), null);
  assert.equal(validateOffsets([]), null);
});

test('the clock runs 5 minutes without a new fetch, then fetches again on request only', async () => {
  const w = world({ serverMs: SERVER });
  await w.sync.getNow();
  const first = w.fetches();

  w.advance(4 * MIN);
  assert.equal(await w.sync.getNow(), SERVER / 1000 + 240);
  assert.equal(w.fetches(), first, 'no fetch inside the 5 minutes');

  w.advance(TIME_SYNC_CACHE_MS);
  await w.sync.getNow();
  assert.ok(w.fetches() > first, 'fetches again after the cache ran out');
});

test('changing the device clock does not move the running clock', async () => {
  const w = world({ serverMs: SERVER });
  await w.sync.getNow();
  w.setDeviceOffset(3 * 3600_000);
  w.advance(MIN);
  assert.equal(await w.sync.getNow(), SERVER / 1000 + 60);
});

test('simultaneous requests share one fetch', async () => {
  const w = world({ serverMs: SERVER });
  await Promise.all([w.sync.getNow(), w.sync.getNow(), w.sync.getNow()]);
  assert.equal(w.fetches(), 3, 'three sources asked once, not nine');
});

test('flush (page back from background) forces a new fetch', async () => {
  const w = world({ serverMs: SERVER });
  await w.sync.getNow();
  const first = w.fetches();
  w.sync.flush();
  await w.sync.getNow();
  assert.ok(w.fetches() > first);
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
