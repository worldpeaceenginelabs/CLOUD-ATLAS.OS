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
  claimIdOf,
  acceptOf,
  counterTagOf,
  searchCells,
  watchedPeer,
  fits,
  categoriesOf,
  anypayOf,
  matchValuesOf,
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
import type { LivePositionMessage } from '../../src/orchestrator/SharedValidationRules';
import { LIVE_ACCEPT_WAIT_SECS, LIVE_END_TTL_SECS, LIVE_TTL_SECS } from '../../src/live/liveTimings';

export interface Claim {
  author: string;
  d: string;
  t: string;
  g: string;
  m: string[];
  /** The p tag of a driver's accept claim. */
  p?: string;
  content: string;
  createdAt: number;
  expiresAt: number;
}

/** What happens to a claim a peer publishes: it goes out and two relays confirm, it goes out but is not confirmed, or it is lost. */
export type ClaimFate = 'ok' | 'unconfirmed' | 'lost';

export class SimWorld {
  now = 1_800_000_000;
  claims = new Map<string, Claim>();
  peers: SimPeer[] = [];
  /** Every claim that reached the relay, in order. */
  claimLog: Claim[] = [];
  private queue: { at: number; seq: number; run: () => void }[] = [];
  private seq = 0;

  /** Seconds a claim needs from the relay to a peer. */
  claimDelay: (c: Claim, to: string) => number = () => 0;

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
    this.claimLog.push(c);
    for (const p of this.peers) if (p.name !== c.author) this.after(this.claimDelay(c, p.name), () => p.onClaim(c));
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
  /** The peer does not hear anything (a phone that is off): claims and positions addressed to it are lost. */
  deaf = false;
  /** Actions that were carried out, in order. */
  actions: LiveAction[] = [];
  /** What the driver's runtime reads from the device: sent with every position. */
  vehicle: { plate: string; color: string; model: string } | null = null;

  /** The device position the peer reports; null = none (no permission, no signal). */
  devicePos: { lat: number; lon: number } | null = { lat: 10.31, lon: 123.88 };
  /** Whether two relays confirm the position events this peer sends. */
  positionDelivered: () => boolean = () => true;
  private positionCreated = 0;

  /** Orders that are still to be delivered. */
  orders: (LiveOrder & { notBefore: number })[] = [];
  /** created_at of the newest claim of this session. */
  private lastCreated = 0;
  /** Claims already handed to the machine (the pipeline's sessionSeen). */
  private seenClaims = new Set<string>();
  /** The device is offline: nothing it sends gets out. */
  offline = false;
  private lastSubs = '';
  matchCode = '1234';

  constructor(readonly world: SimWorld, readonly name: string) {}

  /** `search`: tells a later search of the same peer apart from the first one. */
  start(role: 'requester' | 'provider', content: Record<string, any>, search = '') {
    const started = initLive({ role, model: 'ridehailing', content, ownPubkey: this.name, dTag: `live-${role}-${this.name}${search}`, matchCode: this.matchCode });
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
    const looking = !!s && s.status === 'searching' && s.expiresAt > 0;
    return {
      discovery: looking,
      accepts: looking && s!.role === 'requester',
      peer: s ? watchedPeer(s) : null,
      positions: s?.status === 'matched',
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
    const key = JSON.stringify([l.discovery && s ? searchCells(s) : null, l.accepts, l.peer]);
    if (key === this.lastSubs) return;
    this.lastSubs = key;
    if (!l.discovery && !l.accepts && !l.peer) return;
    for (const c of this.world.liveClaims()) if (c.author !== this.name) this.world.after(this.world.claimDelay(c, this.name), () => this.onClaim(c));
  }

  private run(actions: LiveAction[]) {
    for (const a of actions) {
      this.actions.push(a);
      switch (a.type) {
        case 'publishClaim':
          this.publish(a.purpose);
          break;
        case 'publishFinal': {
          if (this.noClock || this.offline) break;
          const createdAt = Math.max(this.world.now, this.lastCreated + 1);
          this.lastCreated = createdAt;
          this.publishRaw(a.claimId, a.tags, a.body, createdAt, createdAt + LIVE_TTL_SECS);
          break;
        }
        case 'order':
          this.orders.push({ ...a.order, notBefore: this.positionCreated + 1 });
          this.flushOrders();
          break;
        case 'sendAccept':
          this.sendAccept();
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
            ...(this.vehicle && s.role === 'provider' ? { vehicle: this.vehicle } : {}),
            ...(pill ? { pill: { id: pill.id, seq: pill.seq } } : {}),
            ...(s.share.seenPillSeq > 0 ? { ack: s.share.seenPillSeq } : {}),
          };
          const ok = !this.offline && this.positionDelivered();
          if (ok) this.world.sendPosition({ from: this.name, to: partner.pubkey, matchId: partner.requestId, createdAt, message });
          this.feed({ type: 'positionResult', ok, pillSeq: pill?.seq, ...(this.devicePos ? { pos: this.devicePos } : {}) });
          break;
        }
        // The Orchestrator updates the store / releases what the session held; nothing to do in the simulation.
        case 'syncStore':
        case 'vibrate':
        case 'destroy':
        case 'discard':
          break;
      }
    }
  }

  /** As the Orchestrator does it: out as soon as there is time, network and a living request; given up after the wait. */
  private sendAccept() {
    const claimNo = this.state!.claimNo;
    this.world.after(LIVE_ACCEPT_WAIT_SECS, () => {
      if (this.state?.claimNo === claimNo) this.feed({ type: 'acceptTimeout', claimNo });
    });
    const attempt = () => {
      const s = this.state;
      if (!s || s.role !== 'provider' || s.claimNo !== claimNo || s.status !== 'confirming' || s.acceptedAt !== undefined) return;
      if (!this.noClock && !this.offline && s.currentOffer!.expiresAt > this.world.now) this.feed({ type: 'acceptSend' });
      else this.world.after(2, attempt);
    };
    attempt();
  }

  private sendEnd(to: string, requestId: string, end: NonNullable<LivePositionMessage['end']>, createdAt: number) {
    this.world.sendPosition({ from: this.name, to, matchId: requestId, createdAt, message: { pos: null, end } });
  }

  /** What the Orchestrator does with a waiting order: the world's tests call it again when the network is back. */
  flushOrders() {
    if (this.noClock || this.offline) return;
    this.orders = this.orders.filter((o) => {
      if (o.kind !== 'block') this.sendEnd(o.to, o.requestId, o.kind, Math.max(this.world.now, o.notBefore));
      return false;
    });
  }

  private publishRaw(d: string, tags: string[][], content: string, createdAt: number, expiresAt: number) {
    const all = (name: string) => tags.filter((t) => t[0] === name).map((t) => t[1]);
    this.world.publishClaim({ author: this.name, d, t: all('t')[0], g: all('g')[0], m: all('m'), p: all('p')[0], content, createdAt, expiresAt });
  }

  private publish(purpose: ClaimPurpose) {
    if (this.noClock) {
      this.feed({ type: 'claimResult', purpose, ok: false, expiresAt: 0, claimNo: this.state!.claimNo });
      return;
    }
    // A driver reads his position again before a renewal.
    if (purpose === 'heartbeat' && this.state!.role === 'provider' && this.devicePos && this.moving) {
      this.feed({ type: 'moved', lat: this.devicePos.lat, lon: this.devicePos.lon });
    }
    const s = this.state!;
    if (s.status === 'ended' || s.status === 'expired' || s.status === 'cancelled') return;
    const createdAt = Math.max(this.world.now, this.lastCreated + 1);
    const expiresAt = claimExpiry(s, createdAt);
    if (expiresAt === null) return;
    this.lastCreated = createdAt;
    const fate = this.offline ? 'lost' : this.claimFate(purpose);
    this.claimsPublished++;

    // "Encrypted" for one reader: only the addressee gets it back out of the claim.
    const accept = acceptOf(s);
    if (fate !== 'lost') this.publishRaw(claimIdOf(s), claimTags(s, expiresAt), claimBody(s, accept ? JSON.stringify(accept) : undefined), createdAt, expiresAt);
    this.feed({ type: 'claimResult', purpose, ok: fate === 'ok', expiresAt, claimNo: s.claimNo, accept: fate === 'ok' && !!accept });
  }

  onClaim(c: Claim) {
    const s = this.state;
    if (this.deaf || !s || c.expiresAt <= this.world.now || c.t !== counterTagOf(s)) return;
    const l = this.listening;
    // The filter the relay applies: other side, area, category, way to pay; or named in the p tag; or the one watched author.
    const found = l.discovery && searchCells(s).includes(c.g) && c.m.some((v) => matchValuesOf(s.content).includes(v));
    const named = l.accepts && c.p === this.name;
    if (!found && !named && l.peer !== c.author) return;
    this.deliver(c);
  }

  /** The pipeline hands every event over once. */
  private deliver(c: Claim) {
    const id = `${c.author}/${c.d}/${c.createdAt}`;
    if (this.seenClaims.has(id)) return;
    this.seenClaims.add(id);
    const sealed = JSON.parse(c.content).accept;
    const accept = sealed ? JSON.parse(sealed) : null;
    this.feed({
      type: 'counterpartClaim',
      pubkey: c.author,
      requestId: c.d,
      content: c.content,
      createdAt: c.createdAt,
      expiresAt: c.expiresAt,
      ...(accept?.to === this.name ? { accept: accept.body } : {}),
    });
  }

  /** Set for a driver whose position changes are to be taken over. */
  moving = false;

  get status() {
    return this.state?.status;
  }
}
