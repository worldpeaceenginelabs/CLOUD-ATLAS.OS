// A small simulated world for the LIVE machines: a virtual clock, one relay in memory, and peers that carry out
// the machine's actions the way the Orchestrator does. No processes, no sockets, no real time: a test runs in
// milliseconds and can lose messages, delay them, or let a whole minute pass in one step.
//
// This is a development tool and is never shipped. It carries out the same actions as Orchestrator.svelte in a
// few lines each; the process tests in tests/live remain the check that the real Orchestrator agrees with it.

import {
  claimBody,
  claimTags,
  counterTagOf,
  initLive,
  nextDeadline,
  stepLive,
  type LiveAction,
  type LiveInput,
  type LiveState,
} from '../../src/orchestrator/liveMatch';
import { liveExpiration, liveMessageExpiration } from '../../src/orchestrator/SharedValidationRules';

interface Claim {
  author: string;
  d: string;
  t: string;
  g: string;
  content: string;
  createdAt: number;
  expiresAt: number;
}

interface Dm {
  from: string;
  to: string;
  body: { type: string; requestId: string };
}

export class SimWorld {
  now = 1_800_000_000;
  claims = new Map<string, Claim>();
  peers: SimPeer[] = [];
  private queue: { at: number; seq: number; run: () => void }[] = [];
  private seq = 0;

  /** Delay of everything that travels over the relay, in seconds. */
  delay = 0;
  /** Which messages get lost. */
  dropDm: (dm: Dm) => boolean = () => false;

  peer(name: string): SimPeer {
    const p = new SimPeer(this, name);
    this.peers.push(p);
    return p;
  }

  after(secs: number, run: () => void) {
    this.queue.push({ at: this.now + secs, seq: this.seq++, run });
  }

  /** The next moment at which anything is due: a delivery or a peer's deadline. */
  private nextMoment(): number | null {
    const times = this.queue.map((q) => q.at);
    for (const p of this.peers) {
      const d = p.wakeAt();
      if (d !== null) times.push(d);
    }
    return times.length === 0 ? null : Math.min(...times);
  }

  /** Lets time pass step by step; everything that falls due runs at its own moment. */
  advance(secs: number) {
    const end = this.now + secs;
    for (;;) {
      const next = this.nextMoment();
      if (next === null || next > end) break;
      this.now = Math.max(this.now, next);
      this.runDue();
    }
    this.now = end;
  }

  /** Time jumps ahead at once (a device that slept): everything that fell due runs now, once. */
  jump(secs: number) {
    this.now += secs;
    this.runDue();
  }

  /** Runs what is due at `now`. */
  private runDue() {
    for (let guard = 0; guard < 1000; guard++) {
      const i = this.queue.findIndex((q) => q.at <= this.now);
      if (i >= 0) {
        const [item] = this.queue.splice(i, 1);
        item.run();
        continue;
      }
      const due = this.peers.find((p) => p.wakeAt() !== null && p.wakeAt()! <= this.now && !p.tickedAt.has(this.now));
      if (!due) return;
      due.tickedAt.add(this.now);
      due.feed({ type: 'tick' });
    }
    throw new Error('simulation does not settle');
  }

  /** The relay stores a claim (a newer one replaces the older) and hands it to every peer that looks for it. */
  publishClaim(c: Claim) {
    const key = `${c.author}/${c.d}`;
    const old = this.claims.get(key);
    if (old && old.createdAt >= c.createdAt) return;
    this.claims.set(key, c);
    for (const p of this.peers) if (p.name !== c.author) this.after(this.delay, () => p.onClaim(c));
  }

  liveClaims(): Claim[] {
    return [...this.claims.values()].filter((c) => c.expiresAt > this.now);
  }

  /** Hands a message to the relay; false = it was lost and no relay confirmed it. */
  sendDm(dm: Dm): boolean {
    if (this.dropDm(dm)) return false;
    const target = this.peers.find((p) => p.name === dm.to);
    if (target) this.after(this.delay, () => target.onDm(dm));
    return true;
  }
}

export class SimPeer {
  state: LiveState | null = null;
  history: LiveState[] = [];
  claimsPublished = 0;
  tickedAt = new Set<number>();
  /** No validated time: nothing can be stamped or sent. */
  noClock = false;
  /** Publishing the own claim fails. */
  failClaims = false;

  private discovery: { counterTag: string; cells: string[] } | null = null;
  private dmListener = false;

  constructor(readonly world: SimWorld, readonly name: string) {}

  start(role: 'requester' | 'provider', content: Record<string, any>) {
    const started = initLive({ role, model: 'ridehailing', content, ownPubkey: this.name, dTag: `live-${role}-${this.name}` });
    if ('error' in started) throw new Error(started.error);
    this.state = started.state;
    this.history = [started.state];
    this.run(started.actions);
  }

  wakeAt(): number | null {
    return this.state ? nextDeadline(this.state) : null;
  }

  feed(input: LiveInput) {
    if (!this.state) return;
    const step = stepLive(this.state, input, this.world.now);
    this.state = step.state;
    this.history.push(step.state);
    this.run(step.actions);
  }

  private run(actions: LiveAction[]) {
    for (const a of actions) {
      switch (a.type) {
        case 'publishClaim':
          this.publish(a.purpose);
          break;
        case 'startDiscovery':
          this.discovery = { counterTag: counterTagOf(this.state!), cells: [this.state!.geohash] };
          for (const c of this.world.liveClaims()) this.world.after(this.world.delay, () => this.onClaim(c));
          break;
        case 'updateDiscovery':
          this.discovery = { counterTag: a.counterTag, cells: a.cells };
          for (const c of this.world.liveClaims()) this.world.after(this.world.delay, () => this.onClaim(c));
          break;
        case 'startDmListener':
          this.dmListener = true;
          break;
        case 'closeSubs':
          this.discovery = null;
          this.dmListener = false;
          break;
        case 'send':
          if (this.noClock) {
            this.feed({ type: 'sendResult', id: a.entry.id, ok: false });
          } else {
            const delivered = this.world.sendDm({ from: this.name, to: a.entry.to, body: { type: a.entry.type, requestId: a.entry.requestId } });
            this.feed({ type: 'sendResult', id: a.entry.id, ok: delivered });
          }
          break;
        // The Orchestrator ends the workflow / clears the store here; nothing to do in the simulation.
        case 'syncStore':
        case 'finishWorkflow':
        case 'discard':
          break;
      }
    }
  }

  private publish(purpose: 'start' | 'heartbeat' | 'confirm') {
    if (this.noClock || this.failClaims) {
      this.feed({ type: 'claimResult', purpose, ok: false, expiresAt: 0 });
      return;
    }
    const s = this.state!;
    const createdAt = this.world.now;
    const expiresAt = liveExpiration(createdAt);
    this.claimsPublished++;
    this.world.publishClaim({
      author: this.name,
      d: s.dTag,
      t: claimTags(s, expiresAt).find((t) => t[0] === 't')![1],
      g: s.geohash,
      content: claimBody(s),
      createdAt,
      expiresAt,
    });
    this.feed({ type: 'claimResult', purpose, ok: true, expiresAt });
  }

  onClaim(c: Claim) {
    const d = this.discovery;
    if (!this.state || !d || c.t !== d.counterTag || !d.cells.includes(c.g) || c.expiresAt <= this.world.now) return;
    this.feed({ type: 'counterpartClaim', pubkey: c.author, requestId: c.d, content: c.content });
  }

  onDm(dm: Dm) {
    if (!this.state || !this.dmListener) return;
    this.feed({ type: 'dmAccept', sender: dm.from, messageType: dm.body.type, requestId: dm.body.requestId });
  }

  get status() {
    return this.state?.status;
  }
}

export { liveMessageExpiration };
