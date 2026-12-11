// A small simulated world for the LIVE machines: a virtual clock, one relay in memory, and peers that carry out
// the machine's actions the way the Orchestrator does. No processes, no sockets, no real time: a test runs in
// milliseconds and can lose messages, delay them, or let a whole minute pass in one step.
//
// This is a development tool and is never shipped. It carries out the same actions as Orchestrator.svelte in a
// few lines each; the process tests in tests/live remain the check that the real Orchestrator agrees with it.

import {
  claimBody,
  claimTags,
  claimExpiry,
  counterTagOf,
  searchCells,
  watchedPeer,
  fits,
  categoriesOf,
  anypayOf,
  partnerOf,
  restoreLive,
  initLive,
  nextDeadline,
  stepLive,
  type ClaimPurpose,
  type LiveAction,
  type LiveInput,
  type LiveState,
  type LiveOrder,
} from '../../src/live/liveMatch';
import { liveMessageExpiration, type LiveDmMessage, type LivePositionMessage } from '../../src/orchestrator/SharedValidationRules';
import { LIVE_END_TTL_SECS, LIVE_TTL_SECS } from '../../src/live/liveTimings';

export interface Claim {
  author: string;
  d: string;
  t: string;
  g: string;
  c: string[];
  y: string[];
  content: string;
  createdAt: number;
  expiresAt: number;
}

export interface Dm {
  from: string;
  to: string;
  body: LiveDmMessage;
  /** When it was made. */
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
    dm.createdAt ??= this.now;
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

  /** Orders that are still to be delivered. */
  orders: (LiveOrder & { notBefore: number })[] = [];
  /** End events this peer has published, newest per match (what the relay keeps). */
  private lastCreated = new Map<string, number>();
  /** Claims and messages already handed to the machine (the pipeline's sessionSeen). */
  private seenClaims = new Set<string>();
  /** The device is offline: nothing it sends gets out. */
  offline = false;
  private lastSubs = '';
  matchCode = '1234';

  constructor(readonly world: SimWorld, readonly name: string) {}

  start(role: 'requester' | 'provider', content: Record<string, any>) {
    const started = initLive({ role, model: 'ridehailing', content, ownPubkey: this.name, dTag: `live-${role}-${this.name}`, matchCode: this.matchCode });
    if ('error' in started) throw new Error(started.error);
    this.state = started.state;
    this.history = [started.state];
    this.seenClaims.clear();
    this.lastSubs = '';
    this.run(started.actions);
  }

  /** The page was reloaded: only the stored state survives; subscriptions and timers are set up again from it. */
  reload() {
    if (!this.state) return;
    const stored: LiveState = JSON.parse(JSON.stringify(this.state));
    this.lastSubs = '';
    this.seenClaims.clear();
    const step = restoreLive(stored, this.world.now);
    this.state = step.state;
    this.history.push(step.state);
    this.run(step.actions);
    this.resubscribe();
  }

  onPosition(p: { from: string; matchId: string; createdAt: number; message: LivePositionMessage }) {
    if (this.deaf || !this.state || this.state.status !== 'matched' || partnerOf(this.state)?.pubkey !== p.from) return;
    if (p.message.end) this.feed({ type: 'partnerEnd', sender: p.from, matchId: p.matchId, end: p.message.end });
    else this.feed({ type: 'position', sender: p.from, matchId: p.matchId, createdAt: p.createdAt, message: p.message });
  }

  /** Which subscriptions are open follows from the state, as in the Orchestrator. */
  get listening() {
    const s = this.state;
    const looking = !!s && (s.status === 'searching' || s.status === 'confirming') && s.expiresAt > 0;
    return {
      discovery: looking,
      dm: looking ? 'me' : s?.status === 'matched' ? 'partner' : null,
      peer: s ? watchedPeer(s) : null,
    };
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
    this.resubscribe();
  }

  /** A changed subscription is answered by the relay with what it holds. */
  private resubscribe() {
    const s = this.state;
    const l = this.listening;
    const key = JSON.stringify([l.discovery && s ? searchCells(s) : null, l.peer]);
    if (key === this.lastSubs) return;
    this.lastSubs = key;
    if (!l.discovery && !l.peer) return;
    for (const c of this.world.liveClaims()) if (c.author !== this.name) this.world.after(this.world.claimDelay(c), () => this.onClaim(c));
  }

  private run(actions: LiveAction[]) {
    for (const a of actions) {
      this.actions.push(a);
      switch (a.type) {
        case 'publishClaim':
          this.publish(a.purpose, a.attempt);
          break;
        case 'publishFinal': {
          if (this.noClock || this.offline) break;
          const createdAt = Math.max(this.world.now, (this.lastCreated.get(a.dTag) ?? 0) + 1);
          this.lastCreated.set(a.dTag, createdAt);
          this.publishRaw(a.dTag, a.tags, a.body, createdAt, createdAt + LIVE_TTL_SECS);
          break;
        }
        case 'sendFinal':
          if (!this.noClock && !this.offline) {
            this.world.sendDm({ from: this.name, to: a.to, body: { type: 'abort', requestId: a.requestId, offerId: a.offerId, kind: a.kind } });
          }
          break;
        case 'order':
          this.orders.push({ ...a.order, notBefore: this.positionCreated + 1 });
          this.flushOrders();
          break;
        case 'sendEnd':
          if (!this.noClock && !this.offline) this.sendEnd(a.to, a.requestId, a.end, Math.max(this.world.now, this.positionCreated + 1));
          break;
        case 'fetchOffer': {
          const c = this.world.claims.get(`${a.pubkey}/${a.offerId}`);
          if (c) this.world.after(this.world.claimDelay(c), () => this.onFetched(c));
          break;
        }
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
          const ok = !this.offline && this.positionDelivered();
          if (ok) this.world.sendPosition({ from: this.name, to: partner.pubkey, matchId: partner.requestId, createdAt, message });
          this.feed({ type: 'positionResult', ok, pillSeq: pill?.seq, ...(this.devicePos ? { pos: this.devicePos } : {}) });
          break;
        }
        case 'send':
          if (this.noClock || this.offline) {
            this.feed({ type: 'sendResult', id: a.entry.id, ok: false });
          } else {
            const body: LiveDmMessage = { type: a.entry.type, requestId: a.entry.requestId, offerId: a.entry.offerId };
            if (a.entry.kind) body.kind = a.entry.kind;
            if (a.entry.code) body.code = a.entry.code;
            const delivered = this.world.sendDm({ from: this.name, to: a.entry.to, body, createdAt: a.entry.createdAt });
            this.feed({ type: 'sendResult', id: a.entry.id, ok: delivered });
          }
          break;
        // The Orchestrator updates the store / releases what the session held; nothing to do in the simulation.
        case 'syncStore':
        case 'destroy':
        case 'discard':
          break;
      }
    }
  }

  private sendEnd(to: string, requestId: string, end: 'cancel' | 'done', createdAt: number) {
    this.world.sendPosition({ from: this.name, to, matchId: requestId, createdAt, message: { pos: null, end } });
  }

  /** What the Orchestrator does with a waiting order: the world's tests call it again when the network is back. */
  flushOrders() {
    if (this.noClock || this.offline) return;
    this.orders = this.orders.filter((o) => {
      const createdAt = Math.max(this.world.now, o.notBefore);
      if (o.kind === 'cancel') {
        this.sendEnd(o.to, o.requestId, 'cancel', createdAt);
        return false;
      }
      return !this.world.sendDm({ from: this.name, to: o.to, body: { type: 'failed', requestId: o.requestId, offerId: o.offerId, kind: o.abortKind }, createdAt });
    });
  }

  private publishRaw(d: string, tags: string[][], content: string, createdAt: number, expiresAt: number) {
    const all = (name: string) => tags.filter((t) => t[0] === name).map((t) => t[1]);
    this.world.publishClaim({ author: this.name, d, t: all('t')[0], g: all('g')[0], c: all('c'), y: all('y'), content, createdAt, expiresAt });
  }

  private publish(purpose: ClaimPurpose, attempt?: number) {
    if (this.noClock) {
      this.feed({ type: 'claimResult', purpose, ok: false, expiresAt: 0, attempt });
      return;
    }
    // A driver reads his position again before a renewal.
    if (purpose === 'heartbeat' && this.state!.role === 'provider' && this.devicePos && this.moving) {
      this.feed({ type: 'moved', lat: this.devicePos.lat, lon: this.devicePos.lon });
    }
    const s = this.state!;
    if (s.status === 'ended' || s.status === 'expired' || s.status === 'cancelled') return;
    const createdAt = Math.max(this.world.now, (this.lastCreated.get(s.dTag) ?? 0) + 1);
    const expiresAt = claimExpiry(s, createdAt);
    if (expiresAt === null) return;
    this.lastCreated.set(s.dTag, createdAt);
    const fate = this.offline ? 'lost' : this.claimFate(purpose);
    this.claimsPublished++;

    if (fate !== 'lost') this.publishRaw(s.dTag, claimTags(s, expiresAt), claimBody(s), createdAt, expiresAt);
    this.feed({ type: 'claimResult', purpose, ok: fate === 'ok', expiresAt, attempt });
  }

  onClaim(c: Claim) {
    const s = this.state;
    if (this.deaf || !s || c.expiresAt <= this.world.now) return;
    const l = this.listening;
    // The filter the relay applies: other side, area, category, way to pay; or the one watched author.
    const found =
      l.discovery &&
      c.t === counterTagOf(s) &&
      searchCells(s).includes(c.g) &&
      c.c.some((v) => categoriesOf(s.content).includes(v)) &&
      c.y.some((v) => anypayOf(s.content).includes(v));
    if (!found && l.peer !== c.author) return;
    this.deliver(c);
  }

  /** The answer to a question the peer asked the relays: no area filter, only the kind of claim. */
  onFetched(c: Claim) {
    if (this.deaf || !this.state || c.t !== counterTagOf(this.state) || c.expiresAt <= this.world.now) return;
    this.deliver(c);
  }

  /** The pipeline hands every event over once. */
  private deliver(c: Claim) {
    const id = `${c.author}/${c.d}/${c.createdAt}`;
    if (this.seenClaims.has(id)) return;
    this.seenClaims.add(id);
    this.feed({ type: 'counterpartClaim', pubkey: c.author, requestId: c.d, content: c.content, createdAt: c.createdAt, expiresAt: c.expiresAt });
  }

  /** Set for a driver whose position changes are to be taken over. */
  moving = false;

  onDm(dm: Dm) {
    const s = this.state;
    if (this.deaf || !s) return;
    const l = this.listening;
    if (!l.dm || (l.dm === 'partner' && partnerOf(s)?.pubkey !== dm.from)) return;
    const createdAt = dm.createdAt ?? this.world.now;
    const expiresAt = liveMessageExpiration(dm.body.type as 'accept', createdAt);
    if (expiresAt < this.world.now) return;
    this.feed({ type: 'dm', sender: dm.from, eventId: this.world.nextEventId(), createdAt, expiresAt, message: dm.body });
  }

  get status() {
    return this.state?.status;
  }
}
