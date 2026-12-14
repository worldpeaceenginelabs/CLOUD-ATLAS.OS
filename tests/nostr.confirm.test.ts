// NostrClient: an event counts as delivered once a relay answered `OK true`.
// Small relays in this process answer per path: ok, silent, reject, slow, or ok twice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import { NostrClient, generateKeypair, derivePublicKey } from '../src/nostr';

/**
 * 'flaky': answers OK, but closes its first connection right after it was made (the client then reconnects).
 * 'deaf': says nothing at all on its first connection; every later one answers.
 */
type Behaviour = 'ok' | 'silent' | 'reject' | 'slow' | 'twice' | 'flaky' | 'deaf';

async function relay(behaviour: Behaviour) {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  const received: any[] = [];
  /** The subscription ids asked for, one list per connection. */
  const asked: string[][] = [];
  wss.on('connection', (ws) => {
    const no = asked.push([]) - 1;
    if (behaviour === 'flaky' && no === 0) setTimeout(() => ws.close(), 100);
    ws.on('message', (data) => {
      const msg = JSON.parse(String(data));
      if (msg[0] === 'REQ') asked[no].push(msg[1]);
      if (behaviour === 'deaf' && no === 0) return;
      if (msg[0] === 'REQ') ws.send(JSON.stringify(['EOSE', msg[1]]));
      if (msg[0] !== 'EVENT') return;
      received.push(msg[1]);
      const ok = JSON.stringify(['OK', msg[1].id, true, '']);
      if (behaviour === 'ok' || behaviour === 'flaky' || behaviour === 'deaf') ws.send(ok);
      if (behaviour === 'twice') { ws.send(ok); ws.send(ok); }
      if (behaviour === 'reject') ws.send(JSON.stringify(['OK', msg[1].id, false, 'blocked']));
      if (behaviour === 'slow') setTimeout(() => ws.readyState === 1 && ws.send(ok), 700);
    });
  });
  await new Promise((r) => wss.on('listening', r));
  const p = (wss.address() as any).port as number;
  return {
    url: `ws://127.0.0.1:${p}`,
    received,
    asked,
    close: () => {
      for (const ws of wss.clients) ws.terminate();
      wss.close();
    },
  };
}

async function connected(urls: string[]) {
  const client = new NostrClient(generateKeypair().secretKey, { relays: urls });
  client.connect();
  await client.waitReady({ expectedRelays: urls.length, settleQuietMs: 300, timeoutMs: 3000 });
  return client;
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const input = (n = 1) => ({ dTag: 'live-test', kind: 30079, content: '{}', createdAt: 1_800_000_000 + n });
const peer = derivePublicKey(generateKeypair().secretKey);

test('one OK ends the wait at once', async () => {
  const rs = await Promise.all([relay('ok'), relay('silent'), relay('silent')]);
  const client = await connected(rs.map((r) => r.url));
  const t0 = performance.now();
  const result = await client.publishReplaceableConfirmed(input());
  assert.equal(result.delivered, true);
  assert.ok(performance.now() - t0 < 1000);
  assert.equal((client as any).pendingAcks.size, 0);
  client.disconnect();
  rs.forEach((r) => r.close());
});

test('a relay that answers OK twice causes no trouble', async () => {
  const r = await relay('twice');
  const client = await connected([r.url]);
  assert.equal((await client.publishReplaceableConfirmed(input())).delivered, true);
  await pause(100);
  client.disconnect();
  r.close();
});

test('without an OK the event is reported as not delivered; OK false does not count', async () => {
  const rs = await Promise.all([relay('silent'), relay('reject'), relay('reject')]);
  const client = await connected(rs.map((r) => r.url));
  const result = await client.publishReplaceableConfirmed(input(), { timeoutMs: 400 });
  assert.equal(result.delivered, false);
  assert.equal((client as any).pendingAcks.size, 0);
  client.disconnect();
  rs.forEach((r) => r.close());
});

test('answers after the wait are ignored and cause no trouble', async () => {
  const r = await relay('slow');
  const client = await connected([r.url]);
  assert.equal((await client.publishReplaceableConfirmed(input(), { timeoutMs: 200 })).delivered, false);
  await pause(900);
  client.disconnect();
  r.close();
});

test('a relay that reconnects while we wait gets the event and counts', async () => {
  const silent = await relay('silent');
  const flaky = await relay('flaky');
  const client = await connected([silent.url, flaky.url]);
  await pause(400); // the flaky relay has dropped us by now

  assert.equal((await client.publishReplaceableConfirmed(input(), { timeoutMs: 4000 })).delivered, true);
  assert.equal(flaky.received.length, 1);
  client.disconnect();
  silent.close();
  flaky.close();
});

test('after the wait the event is not held: a relay that comes back later does not get it', async () => {
  const silent = await relay('silent');
  const flaky = await relay('flaky');
  const client = await connected([silent.url, flaky.url]);
  await pause(400);

  assert.equal((await client.publishReplaceableConfirmed(input(), { timeoutMs: 200 })).delivered, false);
  await pause(2000); // the flaky relay is back by now
  assert.equal(flaky.received.length, 0);
  client.disconnect();
  silent.close();
  flaky.close();
});

test('one OK is enough for an encrypted message', async () => {
  const rs = await Promise.all([relay('ok'), relay('silent')]);
  const client = await connected(rs.map((r) => r.url));
  assert.equal((await client.sendEncryptedConfirmed(peer, 'hi', 1_800_000_000)).delivered, true);
  client.disconnect();
  rs.forEach((r) => r.close());
});

test('rebuilding the connections: a dead one is replaced, and what waits for an OK gets it on the new one', async () => {
  const r = await relay('deaf');
  const client = await connected([r.url]);
  const sent = client.publishReplaceableConfirmed(input(), { timeoutMs: 4000 });
  await pause(100);
  client.reconnectAll();
  assert.equal((await sent).delivered, true);
  assert.equal(r.asked.length, 2);
  client.disconnect();
  r.close();
});

test('rebuilding the connections: subscriptions are asked again, one-shot queries end as incomplete', async () => {
  const r = await relay('deaf');
  const client = await connected([r.url]);
  client.subscribe('standing', { kinds: [1] }, () => {});
  const one = client.queryRelay(r.url, { kinds: [1] }, { timeoutMs: 5000 });
  await pause(100);
  const t0 = performance.now();
  client.reconnectAll();

  assert.equal((await one).complete, false);
  assert.ok(performance.now() - t0 < 1000);
  await pause(200);
  assert.deepEqual(r.asked[1], ['standing']);
  client.disconnect();
  r.close();
});
