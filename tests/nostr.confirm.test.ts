// NostrClient: relays are connected for a job and let go again, an event is delivered with a relay's `OK true`, at
// most 15 relays are connected at once unless some are kept. Small relays in this process answer per server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import { NostrClient, generateKeypair, MAX_OPEN_RELAYS, type RelayLine } from '../src/nostr';

type Behaviour = 'ok' | 'silent' | 'reject' | 'twice' | 'mute';

/** 'mute': answers neither an event nor a request. */
async function relay(behaviour: Behaviour = 'ok') {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  /** The subscription ids asked for, one list per connection. */
  const asked: string[][] = [];
  /** The filters of every request, as they arrived. */
  const filters: any[] = [];
  wss.on('connection', (ws) => {
    const no = asked.push([]) - 1;
    ws.on('message', (data) => {
      const msg = JSON.parse(String(data));
      if (msg[0] === 'REQ') asked[no].push(msg[1]);
      if (msg[0] === 'REQ') filters.push(...msg.slice(2));
      if (behaviour === 'mute') return;
      if (msg[0] === 'REQ') ws.send(JSON.stringify(['EOSE', msg[1]]));
      if (msg[0] !== 'EVENT') return;
      const ok = JSON.stringify(['OK', msg[1].id, true, '']);
      if (behaviour === 'ok') ws.send(ok);
      if (behaviour === 'twice') { ws.send(ok); ws.send(ok); }
      if (behaviour === 'reject') ws.send(JSON.stringify(['OK', msg[1].id, false, 'blocked']));
    });
  });
  await new Promise((r) => wss.on('listening', r));
  const p = (wss.address() as any).port as number;
  return {
    url: `ws://127.0.0.1:${p}`,
    asked,
    filters,
    drop: () => wss.clients.forEach((ws) => ws.terminate()),
    close: () => {
      for (const ws of wss.clients) ws.terminate();
      wss.close();
    },
  };
}

const client = () => new NostrClient(generateKeypair().secretKey);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const event = (c: NostrClient, n = 1) => c.signReplaceable({ dTag: 'test', kind: 30079, content: '{}', createdAt: 1_800_000_000 + n });
const send = (timeoutMs?: number) => (line: RelayLine) => line.send(event(c0), timeoutMs);
const c0 = client();

test('a relay is connected for its job and let go after it', async () => {
  const r = await relay();
  const c = client();
  const use = await c.use(r.url, (line) => line.send(event(c)));
  assert.deepEqual(use, { state: 'used', value: true, lost: false, refused: false });
  assert.deepEqual(c.getConnectedRelayUrls(), []);
  c.disconnect();
  r.close();
});

test('only OK true counts; no answer within the time does not; a second OK causes no trouble', async () => {
  const rs = await Promise.all([relay('reject'), relay('silent'), relay('twice')]);
  const c = client();
  const values = await Promise.all(rs.map((r) => c.use(r.url, send(300))));
  assert.deepEqual(values.map((u) => u.state === 'used' && u.value), [false, false, true]);
  assert.equal((c as any).acks.size, 0);
  c.disconnect();
  rs.forEach((r) => r.close());
});

test('a relay that cannot be connected is reported as unreachable', async () => {
  const c = client();
  assert.equal((await c.use('ws://127.0.0.1:1', send())).state, 'unreachable');
  c.disconnect();
});

test('a request ends with EOSE, without one it is incomplete after its time', async () => {
  const rs = await Promise.all([relay(), relay('mute')]);
  const c = client();
  const answers = await Promise.all(rs.map((r) => c.use(r.url, (line) => line.request({ kinds: [1] }, 300))));
  assert.deepEqual(answers.map((u) => u.state === 'used' && u.value.complete), [true, false]);
  c.disconnect();
  rs.forEach((r) => r.close());
});

test('one request can carry several filters; CLOSED is a no, silence is not', async () => {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  const requests: unknown[][] = [];
  wss.on('connection', (ws) => {
    ws.on('message', (data) => {
      const msg = JSON.parse(String(data));
      if (msg[0] !== 'REQ') return;
      requests.push(msg.slice(2));
      ws.send(JSON.stringify([msg.length > 3 ? 'EOSE' : 'CLOSED', msg[1]]));
    });
  });
  await new Promise((r) => wss.on('listening', r));
  const url = `ws://127.0.0.1:${(wss.address() as any).port}`;
  const c = client();
  const several = await c.use(url, (line) => line.request([{ kinds: [1] }, { kinds: [2] }], 300));
  assert.equal(several.state === 'used' && several.value.complete, true);
  assert.equal(several.state === 'used' && several.refused, false);
  const refused = await c.use(url, (line) => line.request({ kinds: [1] }, 300));
  assert.equal(refused.state === 'used' && refused.refused, true);
  assert.deepEqual(requests, [[{ kinds: [1] }, { kinds: [2] }], [{ kinds: [1] }]]);
  c.disconnect();
  for (const ws of wss.clients) ws.terminate();
  wss.close();
});

test(`at most ${MAX_OPEN_RELAYS} relays are connected at once; a free place goes to the next`, async () => {
  const rs = await Promise.all(Array.from({ length: 20 }, () => relay()));
  const c = client();
  let most = 0;
  c.onRelayCountChange((n) => (most = Math.max(most, n)));
  const used = await Promise.all(rs.map((r) => c.use(r.url, () => pause(80))));
  assert.equal(used.filter((u) => u.state === 'used').length, 20);
  assert.equal(most, MAX_OPEN_RELAYS);
  c.disconnect();
  rs.forEach((r) => r.close());
});

test('kept relays stay connected, are connected again, and lift the limit', async () => {
  const rs = await Promise.all(Array.from({ length: 18 }, () => relay()));
  const c = client();
  c.keep('ride', rs.map((r) => r.url));
  await pause(300);
  assert.equal(c.getConnectedRelayUrls().length, 18);
  rs[0].drop();
  await pause(1500);
  assert.equal(c.getConnectedRelayUrls().length, 18);
  c.drop('ride');
  assert.equal(c.getConnectedRelayUrls().length, 0);
  c.disconnect();
  rs.forEach((r) => r.close());
});

test('a kept relay that was never reached is down at once', async () => {
  const c = client();
  const down: string[] = [];
  c.onRelayDown((url) => down.push(url));
  c.keep('ride', ['ws://127.0.0.1:1']);
  await pause(300);
  assert.deepEqual(down, ['ws://127.0.0.1:1']);
  c.disconnect();
});

test('after a break only kept relays are built anew, with their subscriptions; running requests end', async () => {
  const rs = await Promise.all([relay(), relay('mute')]);
  const c = client();
  c.subscribe('standing', [rs[0].url], { kinds: [1] }, () => {});
  const one = c.use(rs[1].url, (line) => line.request({ kinds: [1] }, 5000));
  await pause(200);
  c.reconnectAll();
  const answer = await one;
  assert.equal(answer.state === 'used' && answer.value.complete, false);
  assert.equal(answer.state === 'used' && answer.lost, true);
  await pause(300);
  assert.deepEqual(rs[0].asked, [['standing'], ['standing']]);
  assert.equal(rs[1].asked.length, 1);
  c.disconnect();
  rs.forEach((r) => r.close());
});

test('giving up ends the job and lets the relay go', async () => {
  const r = await relay('mute');
  const c = client();
  const stop = new AbortController();
  const job = c.use(r.url, (line) => line.request({ kinds: [1] }, 5000), stop.signal);
  await pause(100);
  stop.abort();
  assert.equal((await job).state, 'aborted');
  assert.deepEqual(c.getConnectedRelayUrls(), []);
  c.disconnect();
  r.close();
});

test('label: signed events carry it, their t values end with it, and every filter of a request asks for it', async () => {
  const r = await relay();
  const c = new NostrClient(generateKeypair().secretKey, { label: 'x1' });
  const signed = c.signReplaceable({ dTag: 'd', kind: 30079, content: '{}', createdAt: 1, tags: [['t', 'need'], ['g', 'w3']] });
  assert.deepEqual(signed.tags, [['d', 'd'], ['t', 'need-x1'], ['g', 'w3'], ['t', 'x1']]);

  await c.use(r.url, (line) => line.request([{ kinds: [30079], '#t': ['need'] }, { kinds: [30081] }]));
  assert.deepEqual(r.filters, [{ kinds: [30079], '#t': ['need-x1'] }, { kinds: [30081], '#t': ['x1'] }]);
  c.disconnect();
  r.close();
});
