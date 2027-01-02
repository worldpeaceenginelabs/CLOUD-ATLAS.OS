import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startRelay } from './relay.mjs';
import { buildPeer } from './build.mjs';

const BUILD = 'tests/live/.build/peer.mjs';
let built = false;

export async function ensureBuilt() {
  if (!built) await buildPeer(BUILD);
  built = true;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Peer {
  constructor(name, port, offsetSecs = 0) {
    this.name = name;
    this.port = port;
    this.offsetSecs = offsetSecs;
    this.states = [];
    this.warnings = [];
    this.start();
  }

  start(stateFile) {
    this.proc = spawn(process.execPath, [BUILD, String(this.port)], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TIME_OFFSET_SECS: String(this.offsetSecs), ...(stateFile ? { STATE_FILE: stateFile } : {}) },
    });
    let buffer = '';
    this.proc.stdout.on('data', (d) => {
      buffer += d;
      let i;
      while ((i = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        try {
          const msg = JSON.parse(line);
          if (msg.state) this.states.push(msg.state);
          if (msg.warn) this.warnings.push(msg.warn);
          if (msg.screen) (this.screens ??= []).push(msg.screen);
          if (msg.clicked !== undefined) (this.clicks ??= []).push(msg);
          if (msg.reloaded) this.reloads = (this.reloads ?? 0) + 1;
        } catch {}
      }
    });
    this.proc.stderr.on('data', (d) => (this.stderr = (this.stderr ?? '') + d));
  }

  get live() { return this.states.at(-1)?.live ?? null; }
  send(cmd) { this.proc.stdin.write(JSON.stringify(cmd) + '\n'); }
  /** A new ride on its way, or why it did not start. */
  get starting() { return this.states.at(-1)?.liveStart ?? null; }
  /** The LiveView's text and the pill's text, as they are on the screen now. */
  async screen() {
    const n = this.screens?.length ?? 0;
    this.send({ cmd: 'screen' });
    await this.waitFor((p) => (p.screens?.length ?? 0) > n, 'screen');
    return this.screens.at(-1);
  }
  click(label) { this.send({ cmd: 'click', label }); }
  /** Publishes a mission (a workflow, like the "new mission" form). */
  publishMission(title) {
    this.send({ cmd: 'missionSubmit', value: { title, description: 'test', location: { kind: 'point', latitude: 10.3, longitude: 123.9 }, lanes: { brainstorming: 'https://example.org/b', meetanddo: '', petition: '', crowdfunding: '' } } });
  }
  /** The device position this peer reports from now on. */
  position(latitude, longitude) { this.send({ cmd: 'position', value: { latitude, longitude } }); }
  /** No time service answers any more (and the time the app had is gone), or they are back. */
  time(down) { this.send({ cmd: 'time', down }); }
  /** Shortens the handshake's waiting times for a test. */
  timings(values) { this.send({ cmd: 'timings', values }); }
  /** The page is reloaded: the process ends, a new one starts with what was on disk. Resolves once it runs. */
  async reload(forget = []) {
    const n = this.reloads ?? 0;
    const dir = mkdtempSync(join(tmpdir(), 'peer-'));
    const file = join(dir, 'state');
    const ended = new Promise((resolve) => this.proc.once('exit', resolve));
    this.send({ cmd: 'reload', file, forget });
    await ended;
    this.start(file);
    await this.waitFor((p) => (p.reloads ?? 0) > n, 'reload');
    rmSync(dir, { recursive: true });
  }
  submit(action, content) {
    // A rider who pays in money names a price.
    const full = { anypay: ['money'], ...content };
    const price = action === 'search' && full.anypay.includes('money') ? { price: 27000, currency: 'VND' } : {};
    this.send({ cmd: 'submit', action, payload: { domain: 'move', model: 'ridehailing', content: { ...price, ...full } } });
  }
  kill() { this.proc.kill(); }

  async waitFor(predicate, what, ms = 8000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (predicate(this)) return;
      await sleep(50);
    }
    throw new Error(`${this.name}: timed out waiting for ${what}. Last live: ${JSON.stringify(this.live)}${this.stderr ? '\n' + this.stderr : ''}`);
  }
}

/** `offsets`: a peer whose clock (all three time services) is that many seconds behind. */
export async function setup(names, offsets = {}) {
  await ensureBuilt();
  const relay = await startRelay();
  const peers = names.map((n) => new Peer(n, relay.port, offsets[n] ?? 0));
  await sleep(1500);
  /** Another peer joins later. */
  const addPeer = async (n) => {
    const peer = new Peer(n, relay.port);
    peers.push(peer);
    await sleep(1500);
    return peer;
  };
  return { relay, peers, addPeer, close: () => { peers.forEach((p) => p.kill()); relay.close(); } };
}

export const RIDER_CONTENT = {
  categoryId: 'person',
  vehicle: 'motorbike',
  location: { geometry: 'route', from: { latitude: 10.3157, longitude: 123.8854 }, to: { latitude: 10.33, longitude: 123.9 } },
};
export const DRIVER_CONTENT = { categoryIds: ['person'], vehicle: 'motorbike', location: { geometry: 'point', point: { latitude: 10.3158, longitude: 123.8855 } } };

import WebSocket from 'ws';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import * as nip44 from 'nostr-tools/nip44';

export const LIVE_TTL = 30;
export const LABEL = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).label;

/** A stranger with a fresh key that publishes straight to the relay, like any other client could. */
export function stranger(port) {
  const sk = generateSecretKey();
  const pubkey = getPublicKey(sk);
  const now = () => Math.floor(Date.now() / 1000);

  const publish = (template) =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/x`);
      ws.on('open', () => ws.send(JSON.stringify(['EVENT', finalizeEvent(template, sk)])));
      ws.on('message', (d) => { ws.close(); resolve(JSON.parse(String(d))); });
      ws.on('error', reject);
    });

  return {
    pubkey,
    /** `accept`: { to, requestId } makes this a driver's claim that accepts the rider `to`. */
    claim: ({ d, t, g, body, accept }) => {
      const created_at = now();
      const price = t.startsWith('need') ? { price: 27000, currency: 'VND' } : {};
      const full = { categoryId: 'person', anypay: ['money'], vehicle: 'motorbike', ...price, ...body };
      const tags = [['d', d], ['t', `${t}-${LABEL}`], ['t', LABEL], ['g', g], ['m', 'person:money:motorbike'], ['expiration', String(created_at + LIVE_TTL)]];
      if (accept) {
        const { to, requestId } = accept;
        full.accept = nip44.encrypt(JSON.stringify({ requestId, since: created_at, relays: ['wss://relay.example.com'] }), nip44.getConversationKey(sk, to));
        tags.push(['p', to]);
      }
      return publish({ kind: 30079, created_at, content: JSON.stringify(full), tags });
    },
  };
}
