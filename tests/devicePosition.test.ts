import test from 'node:test';
import assert from 'node:assert/strict';

// A fake GPS the test drives by hand.
let ok: ((p: any) => void) | null = null;
let fail: ((e: any) => void) | null = null;
let watches = 0;
let cleared = 0;
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
  geolocation: {
    watchPosition(o: any, f: any) { ok = o; fail = f; watches++; return watches; },
    clearWatch() { cleared++; },
  },
} });
const { devicePosition } = await import('../src/cesium/devicePosition');
const fixAt = (latitude: number, longitude: number) => ok!({ coords: { latitude, longitude } });
const denied = () => fail!({ code: 1, PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3, message: 'denied' });

test('no GPS: no position, status stays locating until the GPS answers', () => {
  const release = devicePosition.retain();
  assert.equal(devicePosition.latest(), null);
  let status = '';
  devicePosition.subscribe((s) => (status = s.status))();
  assert.equal(status, 'locating');
  release();
});

test('the watch runs only while somebody holds it, and the latest fix is what everyone reads', () => {
  const before = watches;
  const a = devicePosition.retain();
  const b = devicePosition.retain();
  assert.equal(watches, before + 1, 'one watch for two holders');
  fixAt(10.3, 123.8);
  assert.deepEqual(devicePosition.latest(), { lat: 10.3, lon: 123.8 });
  fixAt(10.4, 123.9);
  assert.deepEqual(devicePosition.latest(), { lat: 10.4, lon: 123.9 }, '"Search Again" gets the newest position');
  const c0 = cleared;
  a();
  assert.equal(cleared, c0, 'still held by the other');
  b();
  assert.equal(cleared, c0 + 1);
  assert.equal(devicePosition.latest(), null, 'nothing is kept after the watch ended');
});

test('GPS out: error without a position; retry watches again and recovers', async () => {
  const release = devicePosition.retain();
  denied();
  let status = '';
  devicePosition.subscribe((s) => (status = s.status))();
  assert.equal(status, 'error');
  assert.equal(devicePosition.latest(), null);
  await assert.rejects(devicePosition.waitForFix());
  const w = watches;
  devicePosition.retry();
  assert.equal(watches, w + 1);
  fixAt(1, 2);
  assert.deepEqual(await devicePosition.waitForFix(), { lat: 1, lon: 2 });
  release();
});
