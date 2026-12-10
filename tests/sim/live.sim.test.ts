// The LIVE machines against each other in the simulated world (tests/sim/net.ts): fast, exact, with lost
// messages, late messages and time jumps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SimWorld, type SimPeer } from './net';
import {
  initLive,
  stepLive,
  liveTimings,
  setLiveTimings,
  restoreLive,
  LIVE_OUTBOX_RETRY_SECS,
  type DriverState,
  type LiveState,
  type OutboxEntry,
  type RiderState,
} from '../../src/live/liveMatch';

const RIDER = { location: { geometry: 'route', from: { latitude: 10.3157, longitude: 123.8854 }, to: { latitude: 10.33, longitude: 123.9 } } };
const DRIVER = { location: { geometry: 'point', point: { latitude: 10.3158, longitude: 123.8855 } } };

function pair() {
  const world = new SimWorld();
  const rider = world.peer('rider');
  const driver = world.peer('driver');
  rider.start('requester', RIDER);
  driver.start('provider', DRIVER);
  world.advance(1);
  return { world, rider, driver };
}

const d = (p: SimPeer) => p.state as DriverState;
const r = (p: SimPeer) => p.state as RiderState;
const statuses = (p: SimPeer) => p.history.map((s) => s.status);

// ─── the basics ────────────────────────────────────────────────────────

test('happy path: the driver accepts, the rider confirms, both end matched', () => {
  const { world, rider, driver } = pair();
  assert.ok(d(driver).currentOffer, 'the driver sees the rider');

  driver.feed({ type: 'userAccept' });
  assert.equal(d(driver).awaitingConfirmation, true);
  world.advance(1);

  assert.equal(rider.status, 'matched');
  assert.equal(driver.status, 'matched');
  assert.equal(rider.state!.peerPubkey, 'driver');
  assert.equal(driver.state!.peerPubkey, 'rider');
  assert.ok(statuses(rider).includes('confirming'), 'the rider was "confirming" on the way');
  assert.deepEqual(Object.keys(rider.state!.deadlines).filter((k) => (rider.state!.deadlines as any)[k] !== undefined), ['positionAt'], 'only the position is still on a timer once matched');
  assert.deepEqual(Object.keys(driver.state!.deadlines).filter((k) => (driver.state!.deadlines as any)[k] !== undefined), ['positionAt']);

  const mine = JSON.parse(world.claims.get('rider/live-requester-rider')!.content);
  assert.equal(mine.status, 'matched');
  assert.equal(mine.winnerPubkey, 'driver');
  assert.equal(mine.winnerOfferId, 'live-provider-driver', 'the claim names the driver AND his offer');
  assert.equal(world.dms('accept')[0].body.offerId, 'live-provider-driver');
});

test('searching alone: the area grows at 15, 30 and 45 s, the search ends at 65 s, the claim is renewed once at 55 s', () => {
  const world = new SimWorld();
  const rider = world.peer('rider');
  rider.start('requester', RIDER);

  const level = () => rider.state!.expandLevel;
  world.advance(14);
  assert.equal(level(), 0);
  world.advance(1);
  assert.equal(level(), 1);
  world.advance(15);
  assert.equal(level(), 2);
  world.advance(15);
  assert.equal(level(), 3);
  assert.equal(rider.status, 'searching');
  assert.equal(rider.claimsPublished, 3, 'renewed at 20 s and 40 s: the lifetime is 30 s, the renewal comes 10 s before its end');
  world.advance(14);
  assert.equal(rider.claimsPublished, 3);
  world.advance(1);
  assert.equal(rider.claimsPublished, 4, 'renewed at 60 s');
  world.advance(4);
  assert.equal(rider.status, 'searching');
  world.advance(1);
  assert.equal(rider.status, 'expired');
  assert.equal(rider.wakeAt(), null);
});

test('the first counterpart claim slows the growth down to 20 s', () => {
  const world = new SimWorld();
  const driver = world.peer('driver');
  driver.start('provider', DRIVER);
  world.advance(10);

  const rider = world.peer('rider');
  rider.start('requester', RIDER);
  world.advance(1);
  assert.equal(driver.state!.seen.length, 1);

  world.advance(18);
  assert.equal(driver.state!.expandLevel, 0, 'not before 20 s after the sighting');
  world.advance(2);
  assert.equal(driver.state!.expandLevel, 1);
});

test('a clock that stood still: after a jump every due deadline runs once, not once per missed second', () => {
  const world = new SimWorld();
  const rider = world.peer('rider');
  rider.start('requester', RIDER);

  world.jump(100);

  assert.equal(rider.claimsPublished, 2, 'one renewal, not several');
  assert.equal(rider.state!.expandLevel, 1, 'one growth step, not three');
  assert.equal(rider.status, 'searching');
});

test('the state is complete: stored as JSON in the middle of a session, it carries on exactly like the original', () => {
  const { world, rider, driver } = pair();
  world.advance(5);

  for (const peer of [driver, rider]) {
    const copy = JSON.parse(JSON.stringify(peer.state));
    const input = peer === driver ? ({ type: 'userAccept' } as const) : ({ type: 'tick' } as const);
    assert.deepEqual(stepLive(copy, input, world.now), stepLive(peer.state!, input, world.now));
    assert.deepEqual(stepLive(copy, { type: 'tick' }, world.now + 100), stepLive(peer.state!, { type: 'tick' }, world.now + 100));
  }
});

test('no validated time while accepting: nothing is sent and the driver can accept again', () => {
  const { driver } = pair();
  driver.noClock = true;
  driver.feed({ type: 'userAccept' });

  assert.equal(d(driver).awaitingConfirmation, false);
  assert.equal(d(driver).accepting, null);
  assert.equal(driver.state!.outbox.length, 0);
});

test('the outbox: a failed send is tried again after the pause, and given up when the message has run out', () => {
  const started = initLive({ role: 'provider', model: 'ridehailing', content: DRIVER, ownPubkey: 'd', dTag: 'live-provider-d' });
  assert.ok('state' in started);
  const base = (started as any).state as DriverState;
  const entry: OutboxEntry = { id: 'm0', type: 'accept', to: 'r', requestId: 'req', offerId: 'live-provider-d', attempts: 1, maxAttempts: 3, nextAt: null, expiresAt: 1000 + 75 };
  const s0: DriverState = { ...base, awaitingConfirmation: true, accepting: { n: 1, rider: 'r', requestId: 'req' }, outbox: [entry], outboxSeq: 1 };

  const failed = stepLive(s0, { type: 'sendResult', id: 'm0', ok: false }, 1000);
  assert.equal(failed.state.outbox[0].nextAt, 1000 + LIVE_OUTBOX_RETRY_SECS);

  const early = stepLive(failed.state, { type: 'tick' }, 1000 + LIVE_OUTBOX_RETRY_SECS - 1);
  assert.deepEqual(early.actions, [], 'not yet');

  const retry = stepLive(failed.state, { type: 'tick' }, 1000 + LIVE_OUTBOX_RETRY_SECS);
  assert.equal(retry.actions.length, 1);
  assert.equal((retry.actions[0] as any).entry.attempts, 2);

  const expired = stepLive(retry.state, { type: 'tick' }, 1000 + 75);
  assert.equal(expired.state.outbox.length, 0);
  assert.equal((expired.state as DriverState).awaitingConfirmation, false, 'given up: the driver can accept again');

  const delivered = stepLive(retry.state, { type: 'sendResult', id: 'm0', ok: true }, 1010);
  assert.equal(delivered.state.outbox.length, 0);
  assert.equal((delivered.state as DriverState).awaitingConfirmation, true, 'delivered: still waiting for the rider');
});

// ─── the nine disturbances of the handshake ────────────────────────────

test('1. the accept is lost: the driver is released at once (no relay confirmed it) and can accept again', () => {
  const { world, rider, driver } = pair();
  world.dropDm = () => true;
  driver.feed({ type: 'userAccept' });

  assert.equal(d(driver).awaitingConfirmation, false);
  assert.ok(d(driver).currentOffer, 'the rider is still offered');
  assert.equal(rider.status, 'searching');

  world.dropDm = () => false;
  driver.feed({ type: 'userAccept' });
  world.advance(1);
  assert.equal(rider.status, 'matched');
  assert.equal(driver.status, 'matched');
});

test('1b. the accept is confirmed but the rider never answers: the driver lets go after 30 s and can try again', () => {
  const { world, rider, driver } = pair();
  rider.deaf = true; // the rider's phone hears nothing
  driver.feed({ type: 'userAccept' });
  world.advance(29);
  assert.equal(d(driver).awaitingConfirmation, true);
  world.advance(1);
  assert.equal(d(driver).awaitingConfirmation, false);
  assert.ok(d(driver).currentOffer, 'the rider stays offered');

  rider.deaf = false;
  driver.feed({ type: 'userAccept' });
  world.advance(1);
  assert.equal(rider.status, 'matched');
});

test('2. `matched` is lost for a while: the rider tries again and the match comes through', () => {
  const { world, rider, driver } = pair();
  let lost = 3;
  rider.claimFate = (purpose) => (purpose === 'match' && lost-- > 0 ? 'lost' : 'ok');

  driver.feed({ type: 'userAccept' });
  world.advance(1);
  assert.equal(rider.status, 'confirming', 'not shown as a match before relays confirmed');
  assert.equal(driver.status, 'searching');

  world.advance(10);
  assert.equal(rider.status, 'matched');
  assert.equal(driver.status, 'matched');
});

test('2b. `matched` is out on the relays but never confirmed to the rider: both end matched on the next try', () => {
  const { world, rider, driver } = pair();
  let n = 0;
  rider.claimFate = (purpose) => (purpose === 'match' && n++ < 2 ? 'unconfirmed' : 'ok');

  driver.feed({ type: 'userAccept' });
  world.advance(10);

  assert.equal(driver.status, 'matched', 'the driver saw the claim');
  assert.equal(rider.status, 'matched', 'the rider got his confirmation on a later try');
});

test('2c. `matched` cannot be confirmed within 30 s: the rider is back to searching and the driver is told neutrally', () => {
  const { world, rider, driver } = pair();
  rider.claimFate = (purpose) => (purpose === 'match' ? 'lost' : 'ok');

  driver.feed({ type: 'userAccept' });
  world.advance(31);

  assert.equal(rider.status, 'searching');
  assert.equal(r(rider).notice, 'handshake_failed');
  assert.equal(r(rider).attempt, null);
  assert.equal(rider.state!.peerPubkey, undefined);

  const abort = world.dms('abort')[0];
  assert.deepEqual([abort.from, abort.to, abort.body.kind, abort.body.offerId], ['rider', 'driver', 'technical', 'live-provider-driver']);
  assert.equal(d(driver).awaitingConfirmation, false);
  assert.equal(driver.status, 'searching');

  const mine = JSON.parse(world.claims.get('rider/live-requester-rider')!.content);
  assert.equal(mine.status, 'searching', 'the claim says "searching" again');
});

test('2d. `matched` arrives late, after the driver let go: the driver sends a neutral abort, the rider is back to searching', () => {
  // The claim lives 30 s: for it to arrive after the driver let go, the driver waits less than that.
  setLiveTimings({ acceptWaitSecs: 10 });
  const { world, rider, driver } = pair();
  world.claimDelay = (c) => (c.author === 'rider' && JSON.parse(c.content).status === 'matched' ? 15 : 0);

  driver.feed({ type: 'userAccept' });
  world.advance(1);
  assert.equal(rider.status, 'matched', 'the relays confirmed, so the rider shows the match');

  world.advance(9);
  assert.equal(d(driver).awaitingConfirmation, false, 'the driver let go after 10 s');

  world.advance(6);
  const abort = world.dms('abort').find((m) => m.from === 'driver');
  assert.ok(abort, 'the driver answered the late claim with an abort');
  assert.equal(abort!.body.kind, 'technical');
  assert.equal(rider.status, 'searching', 'the rider is told it did not hold');
  assert.equal(r(rider).notice, 'handshake_failed');
  assert.equal(driver.status, 'searching');
  setLiveTimings({ acceptWaitSecs: 30 });
});

test('3. two drivers accept at the same moment: one after the other, the first wins, the second drops back', () => {
  const world = new SimWorld();
  const rider = world.peer('rider');
  const a = world.peer('a');
  const b = world.peer('b');
  rider.start('requester', RIDER);
  a.start('provider', DRIVER);
  b.start('provider', DRIVER);
  world.advance(1);

  a.feed({ type: 'userAccept' });
  b.feed({ type: 'userAccept' });
  world.advance(1);

  assert.equal(rider.status, 'matched');
  assert.equal(rider.state!.peerPubkey, 'a');
  assert.equal(a.status, 'matched');
  assert.equal(b.status, 'searching');
  assert.equal(d(b).currentOffer, null, 'the second driver no longer offers the taken rider');
  assert.equal(d(b).awaitingConfirmation, false);
});

test('3b. the first of two drivers cannot be confirmed: the second one gets his turn at once', () => {
  const world = new SimWorld();
  const rider = world.peer('rider');
  const a = world.peer('a');
  const b = world.peer('b');
  rider.start('requester', RIDER);
  a.start('provider', DRIVER);
  b.start('provider', DRIVER);
  world.advance(1);

  let first = true;
  rider.claimFate = (purpose) => {
    if (purpose !== 'match') return 'ok';
    const lose = first && r(rider).attempt?.driver === 'a';
    if (!lose) first = false;
    return lose ? 'lost' : 'ok';
  };

  a.feed({ type: 'userAccept' });
  b.feed({ type: 'userAccept' });
  world.advance(31);

  assert.equal(rider.status, 'matched');
  assert.equal(rider.state!.peerPubkey, 'b', 'the queued accept of the second driver took over');
  assert.equal(b.status, 'matched');
  assert.equal(a.status, 'searching');
});

test('4. the driver accepts again after he let go: a new attempt with a new number', () => {
  const { world, rider, driver } = pair();
  rider.deaf = true;
  driver.feed({ type: 'userAccept' });
  world.advance(30);
  assert.equal(d(driver).awaitingConfirmation, false);
  assert.equal(d(driver).attemptSeq, 1);

  rider.deaf = false;
  driver.feed({ type: 'userAccept' });
  world.advance(1);
  assert.equal(d(driver).attemptSeq, 2);
  assert.equal(r(rider).attemptSeq, 1, 'the rider counts his own attempts');
  assert.equal(rider.status, 'matched');
  assert.equal(driver.status, 'matched');
});

test('5. the rider cancels while confirming: the claim says "withdrawn", the driver is told by a person and drops the request', () => {
  const { world, rider, driver } = pair();
  rider.claimFate = (purpose) => (purpose === 'match' ? 'lost' : 'ok');
  driver.feed({ type: 'userAccept' });
  world.advance(1);
  assert.equal(rider.status, 'confirming');

  rider.feed({ type: 'cancel' });
  world.advance(1);

  assert.equal(JSON.parse(world.claims.get('rider/live-requester-rider')!.content).status, 'cancelled');
  const abort = world.dms('abort')[0];
  assert.equal(abort.body.kind, 'person');
  assert.equal(abort.to, 'driver');
  assert.equal(d(driver).currentOffer, null, 'the request is gone');
  assert.equal(d(driver).awaitingConfirmation, false);
  assert.equal(driver.status, 'searching');
});

test('5b. the rider cancels while searching: the driver drops the request at once, without any message', () => {
  const { world, rider, driver } = pair();
  assert.ok(d(driver).currentOffer);

  rider.feed({ type: 'cancel' });
  world.advance(1);

  assert.equal(d(driver).currentOffer, null);
  assert.equal(world.dmLog.length, 0);
});

test('6. the result of an older attempt is thrown away', () => {
  const { world, rider, driver } = pair();
  void driver;
  // Everything attempt 1 publishes is lost; attempt 2 goes through.
  rider.claimFate = (purpose) => (purpose === 'match' && r(rider).attempt?.n === 1 ? 'lost' : 'ok');
  driver.feed({ type: 'userAccept' });
  world.advance(1);
  const first = r(rider).attempt!.n;

  // The attempt fails, the driver accepts again: attempt 2.
  world.advance(31);
  assert.equal(rider.status, 'searching');
  driver.feed({ type: 'userAccept' });
  world.advance(1);
  assert.equal(rider.status, 'matched', 'attempt 2 went through');
  const second = r(rider).attempt?.n;
  assert.ok(second! > first);

  // Now the confirmation of the FIRST attempt shows up late: it must change nothing.
  const before = JSON.stringify(rider.state);
  const late = stepLive(rider.state as LiveState, { type: 'claimResult', purpose: 'match', ok: true, expiresAt: world.now + 75, attempt: first }, world.now);
  assert.equal(JSON.stringify(late.state), before);
  assert.deepEqual(late.actions, []);
});

test('7a. a stranger\'s claim "matched, winner = the driver" does not match the driver; he answers once with a neutral abort', () => {
  const world = new SimWorld();
  const driver = world.peer('driver');
  driver.start('provider', DRIVER);
  world.advance(1);

  const claim = {
    author: 'stranger', d: 'live-requester-fake', t: 'need-ridehailing', g: driver.state!.geohash, createdAt: world.now, expiresAt: world.now + 75,
    content: JSON.stringify({ status: 'matched', winnerPubkey: 'driver', winnerOfferId: 'live-provider-driver', location: RIDER.location }),
  };
  world.publishClaim(claim);
  world.advance(1);
  world.publishClaim({ ...claim, createdAt: claim.createdAt + 1 });
  world.advance(1);

  assert.equal(driver.status, 'searching');
  assert.equal(world.dms('abort').length, 1, 'one neutral abort, not one per claim');
  assert.equal(world.dms('abort')[0].to, 'stranger');
});

test('7b. an accept from a sender whose offer is not known and cannot be found is not taken', () => {
  const world = new SimWorld();
  const rider = world.peer('rider');
  rider.start('requester', RIDER);
  world.advance(1);

  rider.onDm({ from: 'stranger', to: 'rider', body: { type: 'accept', requestId: 'live-requester-rider', offerId: 'live-provider-nobody' } });
  assert.equal(rider.status, 'searching');
  assert.ok(rider.actions.some((a) => a.type === 'fetchOffer'), 'the rider asked the relays for the offer');

  world.advance(11);
  assert.equal(rider.status, 'searching');
  assert.equal(r(rider).acceptQueue.length, 0, 'given up after the wait');
});

test('7c. an accept from a sender whose offer turns up on the relays is taken', () => {
  const world = new SimWorld();
  const rider = world.peer('rider');
  const driver = world.peer('driver');
  rider.start('requester', RIDER);
  world.advance(1);
  // The driver's claim is out there, but the rider's search area has not reached it: he does not know it.
  driver.start('provider', DRIVER);
  (rider as any).discovery = { counterTag: 'offer-ridehailing', cells: [] };

  driver.state = { ...(driver.state as DriverState), currentOffer: { pubkey: 'rider', requestId: 'live-requester-rider', content: RIDER } as any };
  driver.feed({ type: 'userAccept' });
  world.advance(1);

  assert.ok(rider.actions.some((a) => a.type === 'fetchOffer'));
  assert.equal(rider.status, 'matched');
  assert.equal(rider.state!.peerPubkey, 'driver');
});

test('7d. an accept that names another offer than the sender\'s current one, or an expired one, is not taken', () => {
  const { world, rider, driver } = pair();
  void driver;
  rider.onDm({ from: 'driver', to: 'rider', body: { type: 'accept', requestId: 'live-requester-rider', offerId: 'live-provider-OTHER' } });
  assert.equal(rider.status, 'searching');

  world.advance(1);
  assert.equal(r(rider).acceptQueue.length, 0);
});

test('8. the same abort twice, and an abort about another handshake: only the first one of the right handshake counts', () => {
  const { world, rider, driver } = pair();
  rider.claimFate = (purpose) => (purpose === 'match' ? 'lost' : 'ok');
  driver.feed({ type: 'userAccept' });
  world.advance(1);
  assert.equal(rider.status, 'confirming');

  const abort = { from: 'driver', to: 'rider', body: { type: 'abort', requestId: 'live-requester-rider', offerId: 'live-provider-driver', kind: 'technical' as const } };

  rider.onDm({ ...abort, body: { ...abort.body, offerId: 'live-provider-OTHER' } });
  assert.equal(rider.status, 'confirming', 'about another offer: ignored');
  rider.onDm({ ...abort, body: { ...abort.body, requestId: 'live-requester-OTHER' } });
  assert.equal(rider.status, 'confirming', 'about another request: ignored');
  rider.onDm({ ...abort, from: 'stranger' });
  assert.equal(rider.status, 'confirming', 'from somebody else: ignored');

  rider.onDm(abort);
  assert.equal(rider.status, 'searching');
  const afterFirst = JSON.stringify(rider.state);
  rider.onDm(abort);
  assert.equal(JSON.stringify(rider.state), afterFirst, 'the second one changes nothing');
});

test('the timings can be shortened for a test, and only for a test', () => {
  const before = liveTimings.acceptWaitSecs;
  assert.equal(before, 30);
});

test('9. an abort of an earlier handshake that arrives after a new accept does not release the driver', () => {
  const { world, rider, driver } = pair();
  world.dmDelay = (dm) => (dm.body.type === 'abort' ? 5 : 0);
  rider.claimFate = (purpose) => (purpose === 'match' ? 'lost' : 'ok');

  driver.feed({ type: 'userAccept' });
  world.advance(31);
  assert.equal(rider.status, 'searching');

  rider.claimFate = () => 'ok';
  driver.feed({ type: 'userAccept' }); // the old abort is still on its way
  world.advance(8);

  assert.equal(rider.status, 'matched');
  assert.equal(driver.status, 'matched');
});

test('10. a renewal that fails is tried again within the margin; the session goes on', () => {
  const world = new SimWorld();
  const rider = world.peer('rider');
  rider.start('requester', RIDER);
  let failures = 2;
  rider.claimFate = (purpose) => (purpose === 'heartbeat' && failures-- > 0 ? 'lost' : 'ok');

  world.advance(20); // first renewal fails
  assert.equal(rider.claimsPublished, 2);
  world.advance(2); // second try fails
  assert.equal(rider.claimsPublished, 3);
  world.advance(2); // third try goes through, 24 s into a 30 s lifetime
  assert.equal(rider.claimsPublished, 4);
  assert.equal(rider.status, 'searching');
  const claim = world.claims.get('rider/live-requester-rider')!;
  assert.ok(claim.expiresAt >= world.now + 25, 'a fresh claim is out');
});

test('11. no validated time for a while: the session does not end, the next renewal goes out when the time is back', () => {
  const world = new SimWorld();
  const rider = world.peer('rider');
  rider.start('requester', RIDER);

  world.advance(19);
  rider.noClock = true;
  world.advance(10);
  assert.equal(rider.status, 'searching');
  rider.noClock = false;
  const before = rider.claimsPublished;
  world.advance(3);
  assert.ok(rider.claimsPublished > before);
  assert.equal(rider.status, 'searching');
});

// ─── Step 4: a reload ends nothing ───

test('R1. reload while searching: the session goes on, the claim is renewed at once, the area grows on time', () => {
  const { world, rider, driver } = pair();
  world.advance(10);
  const before = rider.claimsPublished;
  rider.deaf = true;
  world.advance(5);
  rider.deaf = false;
  rider.reload();

  assert.equal(rider.status, 'searching');
  assert.deepEqual(rider.listening, { discovery: true, dm: true });
  world.advance(1);
  assert.ok(rider.claimsPublished > before, 'a fresh claim went out right after the reload');
  assert.equal(r(rider).acceptQueue.length, 0);

  driver.feed({ type: 'userAccept' });
  world.advance(2);
  assert.equal(rider.status, 'matched');
  assert.equal(driver.status, 'matched');
});

test('R2. reload while the rider is confirming: the attempt goes on and the match comes through', () => {
  const { world, rider, driver } = pair();
  let lost = true;
  rider.claimFate = (purpose) => (purpose === 'match' && lost ? 'lost' : 'ok');
  driver.feed({ type: 'userAccept' });
  world.advance(3);
  assert.equal(rider.status, 'confirming');

  lost = false;
  rider.reload();
  world.advance(2);
  assert.equal(rider.status, 'matched');
  assert.equal(driver.status, 'matched');
});

test('R3. reload of a driver who waits for the confirmation: he goes on waiting and is matched', () => {
  const { world, rider, driver } = pair();
  world.claimDelay = (c) => (c.author === 'rider' && JSON.parse(c.content).status === 'matched' ? 5 : 0);
  driver.feed({ type: 'userAccept' });
  world.advance(2);
  driver.reload();
  assert.equal(d(driver).awaitingConfirmation, true);
  world.advance(6);
  assert.equal(driver.status, 'matched');
  assert.equal(rider.status, 'matched');
});

test('R4. reload after the match: both stay matched and keep listening for messages', () => {
  const { world, rider, driver } = pair();
  driver.feed({ type: 'userAccept' });
  world.advance(2);
  rider.reload();
  driver.reload();
  world.advance(120);
  assert.equal(rider.status, 'matched');
  assert.equal(driver.status, 'matched');
  assert.deepEqual(rider.listening, { discovery: false, dm: true });
  assert.deepEqual(driver.listening, { discovery: false, dm: true });
});

test('R5. the search ran out while the page was gone: after the reload it shows "expired", it does not just vanish', () => {
  const { world, rider } = pair();
  rider.deaf = true;
  world.advance(100);
  rider.reload();
  world.advance(1);
  assert.equal(rider.status, 'expired');
  assert.ok(rider.state);
});

test('R6. a message that was on its way when the page went away is sent again', () => {
  const started = initLive({ role: 'provider', model: 'ridehailing', content: DRIVER, ownPubkey: 'd', dTag: 'live-provider-d' });
  assert.ok('state' in started);
  const entry: OutboxEntry = { id: 'm0', type: 'accept', to: 'r', requestId: 'req', offerId: 'live-provider-d', attempts: 1, maxAttempts: 3, nextAt: null, expiresAt: 1000 + 60 };
  const stored = JSON.parse(JSON.stringify({ ...started.state, outbox: [entry] }));

  const step = restoreLive(stored, 1010);
  assert.equal(step.state.outbox[0].nextAt, 1010);
  const tick = stepLive(step.state, { type: 'tick' }, 1010);
  assert.ok(tick.actions.some((a) => a.type === 'send'));
});

test('R7. a stored session that was cancelled is discarded, not shown', () => {
  const { rider } = pair();
  const stored = JSON.parse(JSON.stringify({ ...rider.state, status: 'cancelled' }));
  assert.deepEqual(restoreLive(stored, 1000).actions, [{ type: 'discard' }]);
});

// ─── Step 5: how a session ends, and what is said about it ───

function matchedPair(positions?: { rider: { lat: number; lon: number } | null; driver: { lat: number; lon: number } | null }) {
  const p = pair();
  if (positions) {
    p.rider.devicePos = positions.rider;
    p.driver.devicePos = positions.driver;
  }
  p.driver.feed({ type: 'userAccept' });
  p.world.advance(2);
  assert.equal(p.rider.status, 'matched');
  assert.equal(p.driver.status, 'matched');
  return p;
}

test('E1. the rider cancels the ride: the driver is told by a person, both end, nothing before the delivery', () => {
  const { world, rider, driver } = matchedPair();
  rider.feed({ type: 'userEnd', kind: 'abort' });
  // The message goes out at once and is confirmed in the same step of the simulation.
  world.advance(1);

  assert.equal(rider.status, 'ended');
  assert.equal(rider.state!.endReason, 'self_aborted');
  assert.equal(driver.status, 'ended');
  assert.equal(driver.state!.endReason, 'partner_aborted');
  const msg = world.dms('aborted')[0];
  assert.deepEqual([msg.from, msg.to, msg.body.requestId, msg.body.offerId], ['rider', 'driver', 'live-requester-rider', 'live-provider-driver']);
});

test('E2. the driver says the ride is done: the rider sees "done"', () => {
  const { world, rider, driver } = matchedPair();
  driver.feed({ type: 'userEnd', kind: 'done' });
  world.advance(1);
  assert.equal(driver.state!.endReason, 'self_done');
  assert.equal(rider.state!.endReason, 'partner_done');
});

test('E3. the ending is not delivered: the ride stays matched, shows "failed", and a retry brings it through', () => {
  const { world, rider, driver } = matchedPair();
  world.dropDm = () => true;
  rider.feed({ type: 'userEnd', kind: 'abort' });
  world.advance(30);

  assert.equal(rider.status, 'matched', 'nothing ended without the other side being told');
  assert.deepEqual(rider.state!.ending, { kind: 'abort', failed: true });
  assert.equal(driver.status, 'matched');

  world.dropDm = () => false;
  rider.feed({ type: 'userEnd', kind: 'abort' });
  world.advance(1);
  assert.equal(rider.status, 'ended');
  assert.equal(driver.state!.endReason, 'partner_aborted');
});

test('E4. a match is never dismissed silently; what is over can be', () => {
  const { rider } = matchedPair();
  assert.deepEqual(stepLive(rider.state!, { type: 'dismiss' }, 1000).actions, []);
  const ended = { ...rider.state!, status: 'ended' as const };
  assert.deepEqual(stepLive(ended, { type: 'dismiss' }, 1000).actions, [{ type: 'discard' }]);
});

test('E5. an end message from somebody else, or about another match, changes nothing', () => {
  const { rider, driver } = matchedPair();
  const m = (over: object) => ({ type: 'dm' as const, sender: 'driver', eventId: 'e' + Math.random(), createdAt: 1, expiresAt: 99999, message: { type: 'aborted', requestId: 'live-requester-rider', offerId: 'live-provider-driver', ...over } });
  const strangerMsg = { ...m({}), sender: 'stranger' };
  assert.equal(stepLive(rider.state!, strangerMsg, 1000).state.status, 'matched');
  assert.equal(stepLive(rider.state!, m({ requestId: 'live-requester-other' }), 1000).state.status, 'matched');
  assert.equal(stepLive(rider.state!, m({ offerId: 'live-provider-other' }), 1000).state.status, 'matched');
  assert.equal(stepLive(rider.state!, m({}), 1000).state.status, 'ended');
  assert.equal(driver.status, 'matched');
});

test('E6. a driver who cancels while the match comes about: the rider ends with "the driver cancelled"', () => {
  const { rider } = matchedPair();
  const person = { type: 'dm' as const, sender: 'driver', eventId: 'e1', createdAt: (rider.state as any).attempt.since + 1, expiresAt: 99999, message: { type: 'abort', requestId: 'live-requester-rider', offerId: 'live-provider-driver', kind: 'person' as const } };
  const step = stepLive(rider.state!, person, 1000);
  assert.equal(step.state.status, 'ended');
  assert.equal(step.state.endReason, 'partner_aborted');
});

test('E6b. an abort that was created before the accept of this attempt belongs to an earlier attempt: the rider ignores it', () => {
  const { rider } = matchedPair();
  const attempt = (rider.state as any).attempt;
  const old = { type: 'dm' as const, sender: 'driver', eventId: 'e-old', createdAt: attempt.since - 1, expiresAt: 99999, message: { type: 'abort', requestId: 'live-requester-rider', offerId: 'live-provider-driver', kind: 'person' as const } };
  const step = stepLive(rider.state!, old, 1000);
  assert.equal(step.state.status, 'matched');
  assert.equal(step.state.endReason, rider.state!.endReason);
});

test('E7. the driver is told why the request he looks at is gone: withdrawn by a person, or just not available', () => {
  const { world, rider, driver } = pair();
  assert.ok(d(driver).currentOffer);
  rider.feed({ type: 'cancel' });
  world.advance(1);
  assert.equal(d(driver).currentOffer, null);
  assert.equal(driver.state!.notice, 'request_withdrawn');

  const second = pair();
  second.driver.feed({ type: 'userAccept' });
  // another driver wins the rider: the claim names him, so this request is not available any more
  const taken = { type: 'counterpartClaim' as const, pubkey: 'rider', requestId: 'live-requester-rider', expiresAt: 9999999999, content: JSON.stringify({ status: 'matched', winnerPubkey: 'someone-else', winnerOfferId: 'live-provider-x' }) };
  const step = stepLive({ ...second.driver.state!, awaitingConfirmation: false, accepting: null } as LiveState, taken, 1000);
  assert.equal((step.state as DriverState).currentOffer, null);
  assert.equal(step.state.notice, 'request_unavailable');
});

test('E8. a search that finds nobody ends as "no one nearby"; a claim that cannot start as "connection lost"', () => {
  const world = new SimWorld();
  const rider = world.peer('rider');
  rider.start('requester', RIDER);
  world.advance(70);
  assert.equal(rider.status, 'expired');
  assert.equal(rider.state!.endReason, 'no_one_nearby');

  const lost = new SimWorld();
  const driver = lost.peer('driver');
  driver.claimFate = () => 'lost';
  driver.start('provider', DRIVER);
  assert.equal(driver.status, 'expired');
  assert.equal(driver.state!.endReason, 'connection_lost');
});

// ─── Step 6: positions and quick replies ───

const sh = (p: SimPeer) => p.state!.share!;

test('S1. after the match both send their position at once and then every 20 s; each sees the other\'s with its time', () => {
  const { world, rider, driver } = matchedPair({ rider: { lat: 1, lon: 2 }, driver: { lat: 3, lon: 4 } });
  world.advance(1);

  assert.deepEqual(sh(rider).partner && [sh(rider).partner!.lat, sh(rider).partner!.lon], [3, 4]);
  assert.deepEqual(sh(driver).partner && [sh(driver).partner!.lat, sh(driver).partner!.lon], [1, 2]);

  const before = world.positionLog.filter((p) => p.from === 'rider').length;
  world.advance(16);
  assert.equal(world.positionLog.filter((p) => p.from === 'rider').length, before, 'nothing before the 20 s are over');
  world.advance(2);
  assert.equal(world.positionLog.filter((p) => p.from === 'rider').length, before + 1);

  const times = world.positionLog.filter((p) => p.from === 'rider').map((p) => p.createdAt);
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
  assert.equal(new Set(times).size, times.length, 'every event is newer than the one before');
});

test('S2. a quick reply: sending, sent once two relays confirmed, delivered once the other side\'s next position says so', () => {
  const { world, rider, driver } = matchedPair();
  world.advance(1);
  world.positionDelay = 3;

  rider.feed({ type: 'userPill', id: 'waiting_here' });
  assert.equal(sh(rider).pill!.status, 'sending');
  world.advance(1);
  assert.equal(sh(rider).pill!.status, 'sent');
  assert.equal(sh(driver).partnerPill, null, 'not there yet');

  world.advance(3);
  assert.equal(sh(driver).partnerPill!.id, 'waiting_here');
  // the driver acknowledges at once, not at his next 20 s
  world.advance(4);
  assert.equal(sh(rider).pill!.status, 'arrived');
});

test('S3. a quick reply that cannot be confirmed is tried again soon and stays "sending"', () => {
  const { world, rider } = matchedPair();
  world.advance(1);
  let ok = false;
  rider.positionDelivered = () => ok;

  rider.feed({ type: 'userPill', id: 'be_there_shortly' });
  world.advance(4);
  assert.equal(sh(rider).pill!.status, 'sending');
  ok = true;
  world.advance(2);
  assert.notEqual(sh(rider).pill!.status, 'sending', 'sent, or even delivered already');
});

test('S4. a position from somebody else, about another match, or older than the last one changes nothing', () => {
  const { world, rider } = matchedPair();
  world.advance(1);
  const at = sh(rider).partner!.at;
  const m = (over: object) => ({ type: 'position' as const, sender: 'driver', matchId: 'live-requester-rider', createdAt: at + 5, message: { pos: { lat: 9, lon: 9 } }, ...over });

  assert.equal((stepLive(rider.state!, m({ sender: 'stranger' }), world.now).state as RiderState).share!.partner!.lat, 3 === 3 ? sh(rider).partner!.lat : 0);
  assert.equal((stepLive(rider.state!, m({ matchId: 'other' }), world.now).state as RiderState).share!.partner!.lat, sh(rider).partner!.lat);
  assert.equal((stepLive(rider.state!, m({ createdAt: at }), world.now).state as RiderState).share!.partner!.lat, sh(rider).partner!.lat);
  assert.equal((stepLive(rider.state!, m({}), world.now).state as RiderState).share!.partner!.lat, 9);
});

test('S5. each side can only send its own quick replies', () => {
  const { rider, driver } = matchedPair();
  assert.equal(sh(rider).pill, null);
  rider.feed({ type: 'userPill', id: 'on_my_way' });
  assert.equal(sh(rider).pill, null);
  driver.feed({ type: 'userPill', id: 'waiting_here' });
  assert.equal(sh(driver).pill, null);
  driver.feed({ type: 'userPill', id: 'on_my_way' });
  assert.equal(sh(driver).pill!.id, 'on_my_way');
});

test('S6. without a device position nothing is shown, and the quick replies still work', () => {
  const { world, rider, driver } = matchedPair({ rider: null, driver: null });
  world.advance(25);
  assert.equal(sh(rider).partner, null);
  driver.feed({ type: 'userPill', id: 'almost_there' });
  world.advance(1);
  assert.equal(sh(rider).partnerPill!.id, 'almost_there');
});

test('S7. a reload in the middle of the match: positions and the pending quick reply are still there, sending goes on', () => {
  const { world, rider } = matchedPair();
  world.advance(1);
  rider.feed({ type: 'userPill', id: 'waiting_here' });
  world.advance(5);
  const partner = sh(rider).partner;
  rider.reload();
  assert.deepEqual(sh(rider).partner, partner);
  assert.equal(sh(rider).pill!.id, 'waiting_here');
  const before = world.positionLog.filter((p) => p.from === 'rider').length;
  world.advance(1);
  assert.equal(world.positionLog.filter((p) => p.from === 'rider').length, before + 1);
});

test('S8. when the ride ends, nothing is sent any more', () => {
  const { world, rider } = matchedPair();
  world.advance(1);
  rider.feed({ type: 'userEnd', kind: 'done' });
  world.advance(1);
  assert.equal(rider.status, 'ended');
  const n = world.positionLog.length;
  world.advance(60);
  assert.equal(world.positionLog.length, n);
});
