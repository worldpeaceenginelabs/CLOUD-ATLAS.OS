// NostrClient: an event counts as delivered once enough DISTINCT relays answered `OK true`.
// Small relays in this process answer per path: ok, silent, reject, slow, or ok twice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import { NostrClient, generateKeypair, derivePublicKey } from '../src/nostr';

/** 'flaky': answers OK, but closes its first connection right after it was made (the client then reconnects). */
type Behaviour = 'ok' | 'silent' | 'reject' | 'slow' | 'twice' | 'flaky';

async function relay(behaviour: Behaviour, port = 0) {
  const wss = new WebSocketServer({ port, host: '127.0.0.1' });
  const received: any[] = [];
  let connections = 0;
  wss.on('connection', (ws) => {
    if (behaviour === 'flaky' && connections++ === 0) setTimeout(() => ws.close(), 100);
    ws.on('message', (data) => {
      const msg = JSON.parse(String(data));
      if (msg[0] === 'REQ') ws.send(JSON.stringify(['EOSE', msg[1]]));
      if (msg[0] !== 'EVENT') return;
      received.push(msg[1]);
      const ok = JSON.stringify(['OK', msg[1].id, true, '']);
      if (behaviour === 'ok' || behaviour === 'flaky') ws.send(ok);
      if (behaviour === 'twice') { ws.send(ok); ws.send(ok); }
      if (behaviour === 'reject') ws.send(JSON.stringify(['OK', msg[1].id, false, 'blocked']));
      if (behaviour === 'slow') setTimeout(() => ws.readyState === 1 && ws.send(ok), 700);
    });
  });
  await new Promise((r) => wss.on('listening', r));
  const p = (wss.address() as any).port as number;
  return { url: `ws://127.0.0.1:${p}`, port: p, received, close: () => wss.close() };
}

async function connected(urls: string[]) {
  const client = new NostrClient(generateKeypair().secretKey, { relays: urls });
  client.connect();
  await client.waitReady({ expectedRelays: urls.length, settleQuietMs: 300, timeoutMs: 3000 });
  return client;
}

const input = (n = 1) => ({ dTag: 'live-test', kind: 30079, content: '{}', createdAt: 1_800_000_000 + n });
const peer = derivePublicKey(generateKeypair().secretKey);

test('two OK answers end the wait at once', async () => {
  const rs = await Promise.all([relay('ok'), relay('ok'), relay('ok')]);
  const client = await connected(rs.map((r) => r.url));
  const t0 = performance.now();
  const result = await client.publishReplaceableConfirmed(input());
  assert.equal(result.delivered, true);
  assert.equal(result.confirmedBy.length, 2);
  assert.ok(performance.now() - t0 < 1000);
  client.disconnect();
  rs.forEach((r) => r.close());
});

test('one OK is not enough: after the wait the event is reported as not delivered', async () => {
  const rs = await Promise.all([relay('ok'), relay('silent'), relay('silent')]);
  const client = await connected(rs.map((r) => r.url));
  const result = await client.publishReplaceableConfirmed(input(), { timeoutMs: 400 });
  assert.equal(result.delivered, false);
  assert.equal(result.confirmedBy.length, 1);
  client.disconnect();
  rs.forEach((r) => r.close());
});

test('a relay that answers OK twice counts once', async () => {
  const rs = await Promise.all([relay('twice'), relay('silent')]);
  const client = await connected(rs.map((r) => r.url));
  const result = await client.publishReplaceableConfirmed(input(), { timeoutMs: 400 });
  assert.equal(result.delivered, false);
  assert.equal(result.confirmedBy.length, 1);
  client.disconnect();
  rs.forEach((r) => r.close());
});

test('OK false does not count', async () => {
  const rs = await Promise.all([relay('ok'), relay('reject'), relay('reject')]);
  const client = await connected(rs.map((r) => r.url));
  const result = await client.publishReplaceableConfirmed(input(), { timeoutMs: 400 });
  assert.equal(result.delivered, false);
  client.disconnect();
  rs.forEach((r) => r.close());
});

test('answers after the wait are ignored and cause no trouble', async () => {
  const rs = await Promise.all([relay('ok'), relay('slow')]);
  const client = await connected(rs.map((r) => r.url));
  const result = await client.publishReplaceableConfirmed(input(), { timeoutMs: 200 });
  assert.equal(result.delivered, false);
  await new Promise((r) => setTimeout(r, 900));
  assert.equal((client as any).pendingAcks.size, 0);
  client.disconnect();
  rs.forEach((r) => r.close());
});

test('a relay that reconnects while we wait gets the event from the replay buffer and counts', async () => {
  const steady = await relay('ok');
  const flaky = await relay('flaky');
  const client = await connected([steady.url, flaky.url]);
  await new Promise((r) => setTimeout(r, 400)); // the flaky relay has dropped us by now

  const result = await client.publishReplaceableConfirmed(input(), { timeoutMs: 4000 });
  assert.equal(result.delivered, true);
  assert.ok(result.confirmedBy.includes(flaky.url), 'counted: it got the event after it came back');
  client.disconnect();
  steady.close();
  flaky.close();
});

test('a forgotten replaceable event is not handed to a relay that comes back later', async () => {
  const steady = await relay('ok');
  const flaky = await relay('flaky');
  const client = await connected([steady.url, flaky.url]);
  await new Promise((r) => setTimeout(r, 400));

  await client.publishReplaceableConfirmed(input(), { timeoutMs: 200 });
  client.forgetReplaceable('live-test', 30079);

  await new Promise((r) => setTimeout(r, 2000)); // the flaky relay is back by now
  assert.equal(flaky.received.length, 0);
  client.disconnect();
  steady.close();
  flaky.close();
});

test('an encrypted message: two OK are delivered; with fewer relays than needed it is reported as not delivered at once', async () => {
  const rs = await Promise.all([relay('ok'), relay('ok')]);
  const two = await connected(rs.map((r) => r.url));
  assert.equal((await two.sendEncryptedConfirmed(peer, 'hi', 1_800_000_000)).delivered, true);
  two.disconnect();

  const one = await connected([rs[0].url]);
  const t0 = performance.now();
  assert.equal((await one.sendEncryptedConfirmed(peer, 'hi', 1_800_000_001)).delivered, false);
  assert.ok(performance.now() - t0 < 500);
  one.disconnect();
  rs.forEach((r) => r.close());
});
