// A minimal NIP-01 relay for the tests: keeps events in memory, replaces parameterized-replaceable ones,
// answers REQ with the stored matches plus EOSE, pushes new events to open subscriptions, acknowledges EVENT with OK.
import { WebSocketServer } from 'ws';

export function startRelay(port = 0) {
  const wss = new WebSocketServer({ port, host: '127.0.0.1' });
  const events = new Map();
  const subs = new Set();
  const stats = { received: 0, missionAsked: 0 };
  // What this relay does with an incoming event: 'ok' (store, forward, answer OK), 'silent' (store, forward, no answer),
  // 'reject' (answer OK false, store nothing), 'drop' (do nothing at all). Decided per relay URL and event; tests replace it.
  // `request`: true and this relay URL says nothing at all to a REQ.
  const faults = { handle: (_url, _event) => 'ok', request: (_url) => false };
  // While `hold.promise` is set, the answer to a mission catch-up request (kind 30080 with a page limit) is kept back until it resolves.
  const hold = { promise: null, held: 0 };

  const matches = (f, e) => {
    if (f.ids && !f.ids.includes(e.id)) return false;
    if (f.authors && !f.authors.includes(e.pubkey)) return false;
    if (f.kinds && !f.kinds.includes(e.kind)) return false;
    if (f.since !== undefined && e.created_at < f.since) return false;
    if (f.until !== undefined && e.created_at > f.until) return false;
    for (const key of Object.keys(f)) {
      if (key[0] !== '#') continue;
      const wanted = f[key];
      if (!e.tags.some((t) => t[0] === key.slice(1) && wanted.includes(t[1]))) return false;
    }
    return true;
  };

  wss.on('connection', (ws, req) => {
    const mine = new Set();
    // The test peers reach every one of their relay URLs through this one server: the path is the URL.
    const url = decodeURIComponent((req.url ?? '/').slice(1));

    ws.on('message', async (data) => {
      let msg;
      try { msg = JSON.parse(String(data)); } catch { return; }

      if (msg[0] === 'EVENT') {
        const e = msg[1];
        stats.received++;
        const fault = faults.handle(url, e);
        if (fault === 'drop') return;
        if (fault === 'reject') { ws.send(JSON.stringify(['OK', e.id, false, 'blocked: test'])); return; }
        // NIP-01: an event the relay already has is acknowledged with OK true ("duplicate:"). All relay URLs of a peer
        // lead to this one server, so every copy of an event after the first arrives as a duplicate.
        if (events.has(e.id)) { if (fault !== 'silent') ws.send(JSON.stringify(['OK', e.id, true, 'duplicate: already have this event'])); return; }
        let accepted = true;

        if (e.kind >= 30000 && e.kind < 40000) {
          const d = e.tags.find((t) => t[0] === 'd')?.[1] ?? '';
          const key = `${e.kind}:${e.pubkey}:${d}`;
          const old = [...events.values()].find((x) => `${x.kind}:${x.pubkey}:${x.tags.find((t) => t[0] === 'd')?.[1] ?? ''}` === key);
          if (old && old.created_at >= e.created_at) accepted = false;
          if (old && accepted) events.delete(old.id);
        }

        if (accepted) {
          events.set(e.id, e);
          for (const s of subs) for (const f of s.filters) if (matches(f, e)) { s.ws.send(JSON.stringify(['EVENT', s.id, e])); break; }
        }
        if (fault !== 'silent') ws.send(JSON.stringify(['OK', e.id, accepted, accepted ? '' : 'duplicate: replaced']));
      } else if (msg[0] === 'REQ') {
        const [, id, ...filters] = msg;
        if (faults.request(url)) return;
        // strfry's default (relay.maxTagsPerFilter): at most 3 tag filters.
        if (filters.some((f) => Object.keys(f).filter((k) => k[0] === '#').length > 3)) {
          ws.send(JSON.stringify(['CLOSED', id, 'ERROR: bad req: too many tags in filter']));
          return;
        }
        if (filters.some((f) => f.limit === 100 && f.kinds?.includes(30080) && !f.authors)) {
          stats.missionAsked++;
          if (hold.promise) {
            hold.held++;
            await hold.promise;
          }
        }
        const sent = new Set();
        for (const f of filters) {
          const found = [...events.values()].filter((e) => matches(f, e)).sort((a, b) => b.created_at - a.created_at).slice(0, f.limit ?? 500);
          for (const e of found) if (!sent.has(e.id)) { sent.add(e.id); ws.send(JSON.stringify(['EVENT', id, e])); }
        }
        ws.send(JSON.stringify(['EOSE', id]));
        const sub = { ws, id, filters };
        subs.add(sub);
        mine.add(sub);
      } else if (msg[0] === 'CLOSE') {
        for (const s of [...mine]) if (s.id === msg[1]) { subs.delete(s); mine.delete(s); }
      }
    });

    ws.on('close', () => { for (const s of mine) subs.delete(s); });
  });

  return new Promise((resolve) => wss.on('listening', () => resolve({ port: wss.address().port, close: () => wss.close(), unreachable: () => { wss.close(); wss.clients.forEach((c) => c.terminate()); }, events, stats, faults, subs, hold })));
}
