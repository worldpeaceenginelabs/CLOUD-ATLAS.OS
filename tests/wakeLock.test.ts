import test from 'node:test';
import assert from 'node:assert/strict';
import { createLiveWakeLock } from '../src/live/wakeLock';

function mockApi() {
  const log: string[] = [];
  const locks: { released: boolean; fire: () => void }[] = [];
  const api = {
    request: async (_type: 'screen') => {
      log.push('request');
      let listener: () => void = () => {};
      const lock = {
        released: false,
        release: async () => { lock.released = true; log.push('release'); },
        addEventListener: (_t: 'release', l: () => void) => { listener = l; },
        fire: () => { lock.released = true; listener(); },
      };
      locks.push(lock);
      return lock;
    },
  };
  return { api, log, locks };
}

function mockDoc(initial: 'visible' | 'hidden' = 'visible') {
  const listeners = new Set<() => void>();
  const doc = {
    visibilityState: initial as DocumentVisibilityState,
    addEventListener: (_t: string, l: () => void) => { listeners.add(l); },
    removeEventListener: (_t: string, l: () => void) => { listeners.delete(l); },
  };
  return { doc: doc as any, listeners, show: () => { doc.visibilityState = 'visible'; listeners.forEach((l) => l()); }, hide: () => { doc.visibilityState = 'hidden'; } };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test('W1. the lock is requested when the ride starts and released when it ends; the same value twice asks only once', async () => {
  const { api, log } = mockApi();
  const { doc } = mockDoc();
  const wl = createLiveWakeLock(api, doc);
  wl.hold(true); wl.hold(true);
  await tick();
  assert.deepEqual(log, ['request']);
  wl.hold(false);
  await tick();
  assert.deepEqual(log, ['request', 'release']);
});

test('W2. when the browser releases it (page hidden), it is requested again once the page is visible and the ride goes on', async () => {
  const { api, log, locks } = mockApi();
  const m = mockDoc();
  const wl = createLiveWakeLock(api, m.doc);
  wl.hold(true);
  await tick();
  m.hide();
  locks[0].fire();
  m.show();
  await tick();
  assert.deepEqual(log, ['request', 'request']);
});

test('W3. after the ride ended a page that becomes visible requests nothing', async () => {
  const { api, log, locks } = mockApi();
  const m = mockDoc();
  const wl = createLiveWakeLock(api, m.doc);
  wl.hold(true);
  await tick();
  wl.hold(false);
  locks[0].fire();
  m.show();
  await tick();
  assert.deepEqual(log, ['request', 'release']);
});

test('W4. a request that is answered after the ride ended is released at once', async () => {
  const { api, log } = mockApi();
  const { doc } = mockDoc();
  const wl = createLiveWakeLock(api, doc);
  wl.hold(true);
  wl.hold(false);
  await tick(); await tick();
  assert.deepEqual(log, ['request', 'release']);
});

test('W5. without the API, or when the request is refused, nothing happens and nothing is thrown', async () => {
  const none = createLiveWakeLock(undefined, mockDoc().doc);
  none.hold(true); none.hold(false); none.dispose();

  const refused = createLiveWakeLock({ request: async () => { throw new Error('denied'); } }, mockDoc().doc);
  refused.hold(true);
  await tick();
  refused.hold(false);
});

test('W6. a hidden page does not request; dispose stops listening and releases', async () => {
  const { api, log } = mockApi();
  const m = mockDoc('hidden');
  const wl = createLiveWakeLock(api, m.doc);
  wl.hold(true);
  await tick();
  assert.deepEqual(log, []);
  m.show();
  await tick();
  assert.deepEqual(log, ['request']);
  wl.dispose();
  await tick();
  assert.equal(m.listeners.size, 0);
  assert.deepEqual(log, ['request', 'release']);
});
