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
  discoveryCells,
  partnerOf,
  restoreLive,
  initLive,
  nextDeadline,
  stepLive,
  type ClaimPurpose,
  type LiveAction,
  type LiveInput,
  type LiveState,
} from '../../src/orchestrator/liveMatch';
import { liveExpiration, type LiveDmMessage, type LivePositionMessage } from '../../src/orchestrator/SharedValidationRules';

export interface Claim {
  author: string;
  d: string;
  t: string;
  g: string;
  content: string;
  createdAt: number;
  expiresAt: number;
}

export interface Dm {
  from: string;
  to: string;
  body: LiveDmMessage;
  /** When it was made (set by the world when sent). */
  createdAt?: number;
}

/** What happens to a claim a peer publishes: it goes out and two relays confirm, it goes out but is not confirmed, or it is lost. */
export type ClaimFate = 'ok' | 'unconfirmed' | 'lost';

export class SimWorld {
  now = 1_800_000_000;
  claims = new Map<string, Claim>();
  peers: SimPeer[] = [];
  /** Every message that was sent, in order. */
  dmLog: Dm[] = [];
  private queue: { at: number; seq: number; run: () => void }[] = [];
  private seq = 0;
  private eventSeq = 0;

  /** Seconds a claim needs from the relay to a peer. */
  claimDelay: (c: Claim) => number = () => 0;
  /** Seconds a message needs. */
  dmDelay: (dm: Dm) => number = () => 0;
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

  nextEventId(): string {
    return `ev${this.eventSeq++}`;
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
    for (let guard = 0; ; guard++) {
      if (guard > 5000) throw new Error('advance does not settle: ' + this.peers.map((q) => q.name + ':' + JSON.stringify(q.state?.deadlines) + q.state?.status).join(' | '));
      const next = this.nextMoment();
      if (next === null || next > end) break;
      this.now = Math.max(this.now, next);
      this.runDue();
    }
    this.now = end;
    this.runDue();
  }

  /** Time jumps ahead at once (a device that slept): everything that fell due runs now, once. */
  jump(secs: number) {
    this.now += secs;
    this.runDue();
  }

  /** Runs what is due at `now`. */
  private runDue() {
    for (let guard = 0; guard < 2000; guard++) {
      const i = this.queue.findIndex((q) => q.at <= this.now);
      if (i >= 0) {
        const [item] = this.queue.splice(i, 1);
        item.run();
        continue;
      }
      const due = this.peers.find((p) => p.wakeAt() !== null && p.wakeAt()! <= this.now && (p.tickedAt.get(this.now) ?? 0) < 3);
      if (!due) return;
      due.tickedAt.set(this.now, (due.tickedAt.get(this.now) ?? 0) + 1);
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
    for (const p of this.peers) if (p.name !== c.author) this.after(this.claimDelay(c), () => p.onClaim(c));
  }

  liveClaims(): Claim[] {
    return [...this.claims.values()].filter((c) => c.expiresAt > this.now);
  }

  /** How long a position event is on its way. */
  positionDelay = 0;
  /** Every position event that was handed over, in order. */
  positionLog: { from: string; to: string; createdAt: number; message: LivePositionMessage }[] = [];

  sendPosition(p: { from: string; to: string; matchId: string; createdAt: number; message: LivePositionMessage }) {
    this.positionLog.push({ from: p.from, to: p.to, createdAt: p.createdAt, message: p.message });
    const target = this.peers.find((q) => q.name === p.to);
    if (target) this.after(this.positionDelay, () => target.onPosition(p));
  }

  /** Hands a message to the relay; false = no relay confirmed it. */
  sendDm(dm: Dm): boolean {
    dm.createdAt = this.now;
    this.dmLog.push(dm);
    if (this.dropDm(dm)) return false;
    const target = this.peers.find((p) => p.name === dm.to);
    if (target) this.after(this.dmDelay(dm), () => target.onDm(dm));
    return true;
  }

  dms(type: string): Dm[] {
    return this.dmLog.filter((d) => d.body.type === type);
  }
}

export class SimPeer {
  state: LiveState | null = null;
  history: LiveState[] = [];
  claimsPublished = 0;
  /** How often this peer was ticked at a given moment: a deadline that is due right now may need a second look after the first one changed the state, but never an endless one. */
  tickedAt = new Map<number, number>();
  /** No validated time: nothing can be stamped or sent. */
  noClock = false;
  /** What happens to the claims this peer publishes, by purpose. */
  claimFate: (purpose: ClaimPurpose) => ClaimFate = () => 'ok';
  /** The peer does not hear anything (a phone that is off): claims and messages addressed to it are lost. */
  deaf = false;
  /** Actions that were carried out, in order. */
  actions: LiveAction[] = [];

  /** The device position the peer reports; null = none (no permission, no signal). */
  devicePos: { lat: number; lon: number } | null = { lat: 10.31, lon: 123.88 };
  /** Whether two relays confirm the position events this peer sends. */
  positionDelivered: () => boolean = () => true;
  private positionCreated = 0;

  private discovery: { counterTag: string; cells: string[] } | null = null;
  private dmListener = false;
  private lastCreated = new Map<string, number>();

  constructor(readonly world: SimWorld, readonly name: string) {}

  start(role: 'requester' | 'provider', content: Record<string, any>) {
    const started = initLive({ role, model: 'ridehailing', content, ownPubkey: this.name, dTag: `live-${role}-${this.name}` });
    if ('error' in started) throw new Error(started.error);
    this.state = started.state;
    this.history = [started.state];
    this.run(started.actions);
  }

  /** The page was reloaded: only the stored state survives; subscriptions and timers are set up again from it. */
  reload() {
    if (!this.state) return;
    const stored: LiveState = JSON.parse(JSON.stringify(this.state));
    this.discovery = null;
    this.dmListener = false;
    const step = restoreLive(stored, this.world.now);
    this.state = step.state;
    this.history.push(step.state);
    this.run(step.actions);
  }

  onPosition(p: { from: string; matchId: string; createdAt: number; message: LivePositionMessage }) {
    if (this.deaf || !this.state || !this.dmListener) return;
    this.feed({ type: 'position', sender: p.from, matchId: p.matchId, createdAt: p.createdAt, message: p.message });
  }

  get listening() {
    return { discovery: this.discovery !== null, dm: this.dmListener };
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
      this.actions.push(a);
      switch (a.type) {
        case 'publishClaim':
          this.publish(a.purpose, a.attempt);
          break;
        case 'publishFinal': {
          if (this.noClock) break;
          const createdAt = Math.max(this.world.now, (this.lastCreated.get(a.dTag) ?? 0) + 1);
          this.world.publishClaim({ author: this.name, d: a.dTag, t: a.t, g: a.g, content: a.body, createdAt, expiresAt: liveExpiration(createdAt) });
          break;
        }
        case 'sendFinal':
          if (!this.noClock) {
            this.world.sendDm({ from: this.name, to: a.to, body: { type: 'abort', requestId: a.requestId, offerId: a.offerId, kind: a.kind } });
          }
          break;
        case 'startDiscovery':
          this.discovery = { counterTag: counterTagOf(this.state!), cells: discoveryCells(this.state!.geohash, this.state!.expandLevel) };
          for (const c of this.world.liveClaims()) this.world.after(this.world.claimDelay(c), () => this.onClaim(c));
          break;
        case 'updateDiscovery':
          this.discovery = { counterTag: a.counterTag, cells: a.cells };
          for (const c of this.world.liveClaims()) this.world.after(this.world.claimDelay(c), () => this.onClaim(c));
          break;
        case 'fetchOffer': {
          const c = this.world.claims.get(`${a.pubkey}/${a.offerId}`);
          if (c) this.world.after(this.world.claimDelay(c), () => this.onFetched(c));
          break;
        }
        case 'startDmListener':
          this.dmListener = true;
          break;
        case 'sendPosition': {
          const s = this.state!;
          const partner = partnerOf(s);
          if (this.noClock || !partner || !s.share) {
            this.feed({ type: 'positionResult', ok: false });
            break;
          }
          const createdAt = Math.max(this.world.now, this.positionCreated + 1);
          this.positionCreated = createdAt;
          const pill = s.share.pill;
          const message: LivePositionMessage = {
            pos: this.devicePos,
            ...(pill ? { pill: { id: pill.id, seq: pill.seq } } : {}),
            ...(s.share.seenPillSeq > 0 ? { ack: s.share.seenPillSeq } : {}),
          };
          const ok = this.positionDelivered();
          if (ok) this.world.sendPosition({ from: this.name, to: partner.pubkey, matchId: partner.requestId, createdAt, message });
          this.feed({ type: 'positionResult', ok, pillSeq: pill?.seq });
          break;
        }
        case 'closeDiscovery':
          this.discovery = null;
          break;
        case 'closeSubs':
          this.discovery = null;
          this.dmListener = false;
          break;
        case 'send':
          if (this.noClock) {
            this.feed({ type: 'sendResult', id: a.entry.id, ok: false });
          } else {
            const body: LiveDmMessage = { type: a.entry.type, requestId: a.entry.requestId, offerId: a.entry.offerId };
            if (a.entry.kind) body.kind = a.entry.kind;
            const delivered = this.world.sendDm({ from: this.name, to: a.entry.to, body });
            this.feed({ type: 'sendResult', id: a.entry.id, ok: delivered });
          }
          break;
        // The Orchestrator ends the workflow / clears the store here; nothing to do in the simulation.
        case 'syncStore':
        case 'discard':
          break;
      }
    }
  }

  private publish(purpose: ClaimPurpose, attempt?: number) {
    if (this.noClock) {
      this.feed({ type: 'claimResult', purpose, ok: false, expiresAt: 0, attempt });
      return;
    }
    const s = this.state!;
    const createdAt = Math.max(this.world.now, (this.lastCreated.get(s.dTag) ?? 0) + 1);
    this.lastCreated.set(s.dTag, createdAt);
    const expiresAt = liveExpiration(createdAt);
    const fate = this.claimFate(purpose);
    this.claimsPublished++;

    if (fate !== 'lost') {
      this.world.publishClaim({
        author: this.name,
        d: s.dTag,
        t: claimTags(s, expiresAt).find((t) => t[0] === 't')![1],
        g: s.geohash,
        content: claimBody(s),
        createdAt,
        expiresAt,
      });
    }
    this.feed({ type: 'claimResult', purpose, ok: fate === 'ok', expiresAt, attempt });
  }

  onClaim(c: Claim) {
    const d = this.discovery;
    if (this.deaf || !this.state || !d || c.t !== d.counterTag || !d.cells.includes(c.g) || c.expiresAt <= this.world.now) return;
    this.feed({ type: 'counterpartClaim', pubkey: c.author, requestId: c.d, content: c.content, expiresAt: c.expiresAt });
  }

  /** The answer to a question the peer asked the relays: no area filter, only the kind of claim. */
  onFetched(c: Claim) {
    if (this.deaf || !this.state || c.t !== counterTagOf(this.state) || c.expiresAt <= this.world.now) return;
    this.feed({ type: 'counterpartClaim', pubkey: c.author, requestId: c.d, content: c.content, expiresAt: c.expiresAt });
  }

  onDm(dm: Dm) {
    if (this.deaf || !this.state || !this.dmListener) return;
    this.feed({ type: 'dm', sender: dm.from, eventId: this.world.nextEventId(), createdAt: dm.createdAt ?? this.world.now, expiresAt: this.world.now + 60, message: dm.body });
  }

  get status() {
    return this.state?.status;
  }
}
