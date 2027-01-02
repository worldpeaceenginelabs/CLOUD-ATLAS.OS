// The LIVE machines against each other in the simulated world (tests/sim/net.ts): fast, exact, with lost
// messages, late messages and time jumps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SimWorld, type Claim, type SimPeer } from './net';
import { initLive, searchCells, discoveryCells, claimTags, liveTimings, restoreLive, stepLive, type DriverState, type LiveState, type RiderState } from '../../src/live/liveMatch';
import { cellsInParent, cells5x5, encode } from '../../src/orchestrator/geohash';

const route = { geometry: 'route', from: { latitude: 10.3157, longitude: 123.8854 }, to: { latitude: 10.33, longitude: 123.9 } };
const RIDER = { categoryId: 'person', anypay: ['money'], vehicle: 'motorbike', price: 27000, currency: 'VND', location: route };
const DRIVER = { categoryIds: ['person'], anypay: ['money'], vehicle: 'motorbike', location: { geometry: 'point', point: { latitude: 10.3158, longitude: 123.8855 } } };

function pair() {
  const world = new SimWorld();
  const rider = world.peer('rider');
  const driver = world.peer('driver');
  rider.start('requester', RIDER);
  driver.start('provider', DRIVER);
  world.advance(1);
  return { world, rider, driver };
}

function matched() {
  const p = pair();
  p.driver.feed({ type: 'userAccept' });
  p.world.advance(1);
  assert.equal(p.rider.status, 'matched');
  assert.equal(p.driver.status, 'matched');
  return p;
}

const d = (p: SimPeer) => p.state as DriverState;
const r = (p: SimPeer) => p.state as RiderState;
const statuses = (p: SimPeer) => p.history.map((s) => s.status);
const timers = (s: LiveState) => Object.entries(s.deadlines).filter(([, v]) => v !== undefined).map(([k]) => k);
/** The newest claim of a peer, whatever its claim id. */
const claimOf = (world: SimWorld, name: string) => world.claimLog.filter((c) => c.author === name).at(-1)!;
const bodyOf = (c: Claim) => JSON.parse(c.content);
const isAccept = (c: Claim) => !!bodyOf(c).accept;
const isMatched = (c: Claim) => bodyOf(c).status === 'matched';

// ─── the handshake ─────────────────────────────────────────────────────

test('happy path: accept in the claim, rider matched-with-you, driver confirms, rider shows matched', () => {
  const { world, rider, driver } = pair();
  assert.ok(d(driver).currentOffer, 'the driver sees the rider');

  const since = world.now;
  driver.feed({ type: 'userAccept' });
  world.advance(1);

  assert.equal(rider.status, 'matched');
  assert.equal(driver.status, 'matched');
  assert.ok(statuses(rider).includes('confirming'));
  assert.ok(statuses(driver).includes('confirming'));
  assert.deepEqual(timers(rider.state!), ['positionAt']);
  assert.deepEqual(timers(driver.state!), ['positionAt']);

  const mine = bodyOf(claimOf(world, 'rider'));
  assert.deepEqual([mine.status, mine.winnerPubkey, mine.winnerOfferId], ['matched', 'driver', 'live-provider-driver']);
  const his = bodyOf(claimOf(world, 'driver'));
  assert.deepEqual([his.status, his.winnerPubkey, his.winnerRequestId, his.accept], ['matched', 'rider', 'live-requester-rider', undefined]);

  for (const name of ['rider', 'driver']) assert.equal(claimOf(world, name).expiresAt, since + 60, 'a matched claim ends with the handshake window');
});

test('the accept claim is a searching offer that names the rider; its renewals keep the time of the accept', () => {
  const { world, rider, driver } = pair();
  rider.deaf = true;
  const since = world.now;
  driver.feed({ type: 'userAccept' });
  // The rider goes on searching, so the driver hears him.
  world.advance(45);

  const accepts = world.claimLog.filter(isAccept);
  assert.ok(accepts.length >= 3, 'renewed while confirming');
  for (const c of accepts) {
    assert.deepEqual([bodyOf(c).status, c.p, c.expiresAt - c.createdAt], ['searching', 'rider', 30]);
    assert.equal(JSON.parse(bodyOf(c).accept).body.since, since);
  }
  assert.equal(driver.status, 'confirming');
});

test('the rider never gets the accept: after 60 s the driver searches on and does not offer this rider again', () => {
  const { world, rider, driver } = pair();
  rider.deaf = true;
  const since = world.now;
  driver.feed({ type: 'userAccept' });
  world.advance(since + 59 - world.now);
  assert.equal(driver.status, 'confirming');
  world.advance(2);
  assert.equal(driver.status, 'searching');
  assert.equal(driver.state!.claimNo, 1);
  assert.deepEqual(d(driver).declined, ['rider:live-requester-rider']);
  world.advance(60);
  assert.equal(d(driver).currentOffer, null);
  assert.equal(claimOf(world, 'driver').d, 'live-provider-driver.1');
});

test('the rider goes quiet: after 30 s the driver searches on; that search is not offered again, a new one is', () => {
  const { world, rider, driver } = pair();
  rider.offline = true;
  rider.deaf = true;
  driver.feed({ type: 'userAccept' });
  world.advance(29);
  assert.equal(driver.status, 'confirming');
  world.advance(2);
  assert.equal(driver.status, 'searching');
  assert.deepEqual(d(driver).declined, ['rider:live-requester-rider']);
  rider.offline = false;
  rider.deaf = false;
  world.advance(30);
  assert.equal(d(driver).currentOffer, null);
  rider.feed({ type: 'cancel' });
  rider.start('requester', RIDER, '-again');
  world.advance(2);
  assert.equal(d(driver).currentOffer?.requestId, 'live-requester-rider-again');
});

test('the driver goes quiet: after 30 s the rider searches on under a new claim id and says so to the driver', () => {
  const { world, rider, driver } = pair();
  driver.claimFate = (purpose) => (purpose === 'confirm' ? 'lost' : 'ok');
  driver.feed({ type: 'userAccept' });
  world.advance(29);
  assert.equal(rider.status, 'confirming');
  assert.equal(driver.status, 'matched');
  world.advance(3);
  assert.equal(rider.status, 'searching');
  assert.equal(rider.state!.claimNo, 1);
  assert.equal(claimOf(world, 'rider').d, 'live-requester-rider.1');
  assert.equal(driver.status, 'searching', '"failed" reached the matched driver');
  assert.equal(driver.state!.notice, 'handshake_failed');
  assert.deepEqual(d(driver).declined, ['rider:live-requester-rider']);
  assert.deepEqual(r(rider).declined, ['driver']);
  assert.equal(d(driver).currentOffer, null, 'neither side takes the other again in this search');
});

test('the "failed" of the rider is kept until it gets out', () => {
  const { world, rider, driver } = pair();
  driver.claimFate = (purpose) => (purpose === 'confirm' ? 'lost' : 'ok');
  driver.feed({ type: 'userAccept' });
  world.advance(2);
  rider.offline = true;
  world.advance(70);
  assert.equal(rider.status, 'searching');
  assert.equal(rider.orders.length, 1);
  assert.equal(driver.status, 'matched');
  rider.offline = false;
  rider.flushOrders();
  world.advance(1);
  assert.equal(driver.status, 'searching');
});

test('the rider takes the first accept; the other driver reads the answer in the rider\'s claim', () => {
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
  world.advance(3);

  assert.equal(rider.state!.peerPubkey, 'a');
  assert.equal(a.status, 'matched');
  assert.equal(b.status, 'searching');
  assert.equal(b.state!.notice, 'not_selected');
  assert.equal(b.state!.claimNo, 1);
  assert.deepEqual(d(b).declined, []);
});

test('a second driver who lost the rider\'s "matched" sees him give up and does not offer that search again', () => {
  const world = new SimWorld();
  const rider = world.peer('rider');
  const a = world.peer('a');
  const b = world.peer('b');
  rider.start('requester', RIDER);
  a.start('provider', DRIVER);
  b.start('provider', DRIVER);
  world.advance(1);
  // B does not hear the rider's "matched" (a lost event), so he accepts too. A sends his accept and is gone.
  world.claimDelay = (c, to) => (to === 'b' && c.author === 'rider' && isMatched(c) ? 1000 : 0);
  a.feed({ type: 'userAccept' });
  b.feed({ type: 'userAccept' });
  a.offline = true;
  a.deaf = true;
  world.advance(5);
  assert.equal(rider.state!.peerPubkey, 'a');
  assert.equal(b.status, 'confirming');
  world.advance(35);
  // B's claim for the old claim id is of no use; he sees the new one, so both are searching.
  assert.equal(rider.status, 'searching');
  assert.equal(b.status, 'searching');
  assert.equal(d(b).currentOffer, null);
  assert.deepEqual(r(rider).declined, ['a'], 'the rider holds nothing against B');
});

test('a driver who searches wider than the rider accepts from outside the rider\'s area: the p tag brings it', () => {
  const world = new SimWorld();
  const rider = world.peer('rider');
  const driver = world.peer('driver');
  rider.start('requester', RIDER);
  driver.start('provider', { ...DRIVER, location: { geometry: 'point', point: { latitude: 10.3158, longitude: 123.875 } } } as any);
  // The driver has searched alone for a while and sees two steps around himself.
  world.advance(1);
  driver.feed({ type: 'tick' });
  driver.state = { ...driver.state!, expandLevel: 3, deadlines: { ...driver.state!.deadlines, expandAt: undefined } };
  assert.ok(!searchCells(rider.state!).includes(driver.state!.geohash), 'the driver is outside the rider\'s area');
  world.advance(25);
  assert.ok(d(driver).currentOffer, 'the driver sees the rider');
  driver.feed({ type: 'userAccept' });
  world.advance(1);
  assert.equal(rider.status, 'matched');
  assert.equal(driver.status, 'matched');
});

test('a lost accept claim is published again after a moment', () => {
  const { world, rider, driver } = pair();
  let lost = 1;
  driver.claimFate = (purpose) => (purpose === 'accept' && lost-- > 0 ? 'lost' : 'ok');
  driver.feed({ type: 'userAccept' });
  assert.equal(rider.status, 'searching');
  world.advance(3);
  assert.equal(rider.status, 'matched');
  assert.equal(driver.status, 'matched');
});

test('a lost "matched" of the rider and of the driver is published again', () => {
  const { world, rider, driver } = pair();
  let riderLost = 2;
  let driverLost = 2;
  rider.claimFate = (purpose) => (purpose === 'match' && riderLost-- > 0 ? 'lost' : 'ok');
  driver.claimFate = (purpose) => (purpose === 'confirm' && driverLost-- > 0 ? 'lost' : 'ok');
  driver.feed({ type: 'userAccept' });
  world.advance(15);
  assert.equal(rider.status, 'matched');
  assert.equal(driver.status, 'matched');
});

// ─── the order in which claims arrive ──────────────────────────────────

test('order: the accept arrives after the newer "cancelled" of the same driver: it is ignored', () => {
  const { world, rider, driver } = pair();
  world.claimDelay = (c, to) => (to === 'rider' && isAccept(c) ? 5 : 0);
  driver.feed({ type: 'userAccept' });
  driver.feed({ type: 'cancel' });
  world.advance(20);
  assert.equal(rider.status, 'searching');
  assert.ok(!statuses(rider).includes('confirming'));
});

test('order: an accept for a claim id the rider has left is not taken', () => {
  const { world, rider, driver } = pair();
  world.claimDelay = (c, to) => (to === 'rider' && isAccept(c) ? 3 : 0);
  driver.feed({ type: 'userAccept' });
  rider.state = { ...r(rider), claimNo: 1 };
  world.advance(10);
  assert.equal(rider.status, 'searching');
});

test('order: the rider\'s old "matched" arrives after his newer claim: the driver does not match', () => {
  const { world, rider, driver } = pair();
  world.claimDelay = (c, to) => (to === 'driver' && c.author === 'rider' && isMatched(c) ? 45 : 0);
  driver.feed({ type: 'userAccept' });
  world.advance(90);
  assert.ok(!statuses(driver).includes('matched'));
  assert.ok(!statuses(rider).includes('matched'));
});

test('order: the driver\'s "matched" arrives after the rider gave up: the rider stays searching', () => {
  const { world, rider, driver } = pair();
  world.claimDelay = (c, to) => (to === 'rider' && c.author === 'driver' && isMatched(c) ? 40 : 0);
  driver.feed({ type: 'userAccept' });
  world.advance(90);
  assert.ok(!statuses(rider).includes('matched'));
  assert.equal(driver.status, 'searching');
});

test('order: the rider\'s new claim id reaches the confirming driver: back to searching', () => {
  const { world, rider, driver } = pair();
  world.claimDelay = (c, to) => (to === 'driver' && c.author === 'rider' && isMatched(c) ? 1000 : 0);
  driver.claimFate = (purpose) => (purpose === 'accept' || purpose === 'heartbeat' ? 'ok' : 'lost');
  driver.feed({ type: 'userAccept' });
  world.advance(1);
  assert.equal(rider.status, 'confirming');
  // The rider cannot hear the driver's renewals: after 30 s of silence he gives up.
  rider.deaf = true;
  world.advance(31);
  assert.equal(rider.status, 'searching');
  assert.equal(driver.status, 'searching');
  assert.equal(d(driver).currentOffer, null);
  assert.deepEqual(d(driver).declined, ['rider:live-requester-rider']);
});

test('order: the driver\'s new claim id reaches the confirming rider: he searches on', () => {
  const { world, rider, driver } = pair();
  rider.claimFate = (purpose) => (purpose === 'match' ? 'lost' : 'ok');
  driver.feed({ type: 'userAccept' });
  world.advance(1);
  assert.equal(rider.status, 'confirming');
  driver.state = { ...d(driver), deadlines: { ...driver.state!.deadlines, silenceAt: world.now + 1 } };
  world.advance(2);
  assert.equal(driver.status, 'searching');
  assert.equal(rider.status, 'searching');
  assert.equal(rider.state!.notice, 'handshake_failed');
  assert.equal(rider.orders.length, 0, 'the driver is out already: nothing to tell him');
});

// ─── what fits ─────────────────────────────────────────────────────────

test('only claims with a common category, way to pay and vehicle are seen', () => {
  for (const [content, seen] of [
    [{ ...DRIVER, categoryIds: ['food', 'person'] }, true],
    [{ ...DRIVER, anypay: ['swap', 'money'] }, true],
    [{ ...DRIVER, categoryIds: ['food'] }, false],
    [{ ...DRIVER, anypay: ['free'] }, false],
    [{ ...DRIVER, vehicle: 'car' }, false],
  ] as const) {
    const world = new SimWorld();
    const rider = world.peer('rider');
    const driver = world.peer('driver');
    rider.start('requester', RIDER);
    driver.start('provider', content as any);
    world.advance(2);
    assert.equal(!!d(driver).currentOffer, seen, JSON.stringify(content));
    assert.equal(rider.state!.seen.length, seen ? 1 : 0);
  }
});

test('the vehicle decides: a rider only sees and is seen by drivers of the vehicle he named', () => {
  for (const [riderVehicle, driverVehicle, seen] of [
    ['motorbike', 'motorbike', true],
    ['motorbike', 'car', false],
    ['car', 'motorbike', false],
    ['car', 'car', true],
  ] as const) {
    const world = new SimWorld();
    const rider = world.peer('rider');
    const driver = world.peer('driver');
    rider.start('requester', { ...RIDER, vehicle: riderVehicle });
    driver.start('provider', { ...DRIVER, vehicle: driverVehicle } as any);
    world.advance(2);
    assert.equal(!!d(driver).currentOffer, seen, `${riderVehicle} / ${driverVehicle}`);
    assert.equal(rider.state!.seen.length, seen ? 1 : 0, `${riderVehicle} / ${driverVehicle}`);
  }
});

test('every claim, the withdrawn one included, names category, way to pay and vehicle', () => {
  const { world, rider } = pair();
  const expected = ['person:money:motorbike'];
  assert.deepEqual(claimOf(world, 'rider', 'requester').m, expected);
  assert.deepEqual(claimTags(rider.state!, 1).filter((t) => t[0] === 'm'), expected.map((v) => ['m', v]));
  rider.feed({ type: 'cancel' });
  assert.deepEqual(claimOf(world, 'rider', 'requester').m, expected);
});

test('a session without category, AnyPay or vehicle does not start', () => {
  for (const content of [{ location: route, anypay: ['money'], vehicle: 'car' }, { location: route, categoryId: 'person', vehicle: 'car' }, { location: route, categoryId: 'person', anypay: ['money'] }]) {
    const out = initLive({ role: 'requester', model: 'ridehailing', content, ownPubkey: 'x', dTag: 'x' });
    assert.ok('error' in out);
  }
});

// ─── searching ─────────────────────────────────────────────────────────

test('only the rider has a time limit; when it is up he withdraws his claim', () => {
  const world = new SimWorld();
  const rider = world.peer('rider');
  rider.start('requester', RIDER);
  world.advance(200);
  assert.equal(rider.status, 'expired');
  assert.equal(JSON.parse(claimOf(world, 'rider', 'requester').content).status, 'cancelled');
  assert.deepEqual(timers(rider.state!), []);

  const driver = world.peer('driver');
  driver.start('provider', DRIVER);
  world.advance(3600);
  assert.equal(driver.status, 'searching');
});

test('the largest area is the parent cell and the 5x5 around the own one', () => {
  const g = encode(10.3157, 123.8854, 6);
  const all = new Set(discoveryCells(g, 3));
  for (const c of [...cellsInParent(g), ...cells5x5(g)]) assert.ok(all.has(c));
});

test('the driver area moves with him; the old cells are watched 30 s longer', () => {
  const world = new SimWorld();
  const driver = world.peer('driver');
  driver.moving = true;
  driver.start('provider', DRIVER);
  world.advance(1);
  const before = driver.state!.geohash;
  driver.devicePos = { lat: 10.36, lon: 123.93 };
  world.advance(20);
  assert.notEqual(driver.state!.geohash, before);
  assert.ok(searchCells(driver.state!).includes(before));
  assert.equal(claimOf(world, 'driver', 'provider').g, driver.state!.geohash);
  world.advance(31);
  assert.equal(driver.state!.oldCells.length, 0);
});

test('a request without a heartbeat disappears after 30 s', () => {
  const { world, rider, driver } = pair();
  rider.offline = true;
  world.advance(31);
  assert.equal(d(driver).currentOffer, null);
});

test('a declined search is not shown again, also under a new claim id, and the rider learns of it once per driver', () => {
  const { world, rider, driver } = pair();
  const claims = driver.claimsPublished;
  driver.feed({ type: 'userReject' });
  assert.equal(d(driver).currentOffer, null);
  assert.equal(driver.claimsPublished, claims + 1, 'the claim that names the declined search');
  assert.equal(world.positionLog.length, 0);
  world.advance(22);
  assert.equal(d(driver).currentOffer, null, 'the heartbeat does not bring it back');
  assert.deepEqual(r(rider).declinedBy, ['driver'], 'counted once, however often the claim arrives');
  rider.state = { ...r(rider), claimNo: 1 };
  world.advance(22);
  assert.equal(claimOf(world, 'rider').d, 'live-requester-rider.1');
  assert.equal(d(driver).currentOffer, null);
  driver.start('provider', DRIVER);
  world.advance(2);
  assert.equal(d(driver).currentOffer?.pubkey, 'rider', 'a new session of the driver shows him again');
});

test('a claim "matched, winner = driver" from somebody he never accepted does not match him', () => {
  const { world, driver } = pair();
  driver.feed({ type: 'counterpartClaim', pubkey: 'stranger', requestId: 'x', content: JSON.stringify({ ...RIDER, status: 'matched', winnerPubkey: 'driver', winnerOfferId: 'live-provider-driver' }), createdAt: world.now, expiresAt: world.now + 30 });
  assert.equal(driver.status, 'searching');
});

test('a second Accept while one is running does nothing', () => {
  const { world, rider, driver } = pair();
  rider.deaf = true;
  driver.feed({ type: 'userAccept' });
  driver.feed({ type: 'userAccept' });
  assert.equal(world.claimLog.filter(isAccept).length, 1);
});

test('the search runs out while the accept is on its way: the claim is withdrawn, the driver searches on', () => {
  const { world, rider, driver } = pair();
  rider.deaf = true;
  rider.state = { ...rider.state!, deadlines: { graceAt: world.now + 1 } };
  driver.feed({ type: 'userAccept' });
  world.advance(3);
  assert.equal(rider.status, 'expired');
  assert.equal(driver.status, 'searching');
  assert.equal(d(driver).currentOffer, null);
  assert.equal(driver.state!.notice, 'request_withdrawn');
});

test('a cancel in the same second as a position is newer than the position', () => {
  const { world, driver, rider } = matched();
  world.advance(20);
  const last = world.positionLog.filter((p) => p.from === 'driver').at(-1)!;
  driver.feed({ type: 'userEnd', kind: 'abort' });
  const end = world.positionLog.at(-1)!;
  assert.equal(end.message.end, 'cancel');
  assert.ok(end.createdAt > last.createdAt);
  world.advance(1);
  assert.equal(rider.status, 'ended');
  assert.equal(rider.state!.endReason, 'partner_aborted');
});

test('nothing is sent from a session that is over', () => {
  const { world, rider, driver } = matched();
  rider.feed({ type: 'userEnd', kind: 'done' });
  world.advance(1);
  assert.equal(driver.status, 'ended');
  const claims = driver.claimsPublished + rider.claimsPublished;
  const positions = world.positionLog.length;
  for (const p of [driver, rider]) {
    p.feed({ type: 'tick' });
    p.feed({ type: 'userPill', id: p === driver ? 'on_my_way' : 'waiting_here' });
    p.feed({ type: 'userEnd', kind: 'abort' });
    p.feed({ type: 'cancel' });
  }
  world.advance(600);
  assert.equal(driver.claimsPublished + rider.claimsPublished, claims);
  assert.equal(world.positionLog.length, positions);
});

// ─── cancel during the handshake ───────────────────────────────────────

test('the rider cancels while confirming although the driver already shows matched: the driver searches on', () => {
  const { world, rider, driver } = pair();
  driver.claimFate = (purpose) => (purpose === 'confirm' ? 'lost' : 'ok');
  driver.feed({ type: 'userAccept' });
  world.advance(2);
  assert.equal(driver.status, 'matched');
  rider.feed({ type: 'cancel' });
  world.advance(1);
  assert.equal(rider.status, 'cancelled');
  assert.equal(driver.status, 'searching');
  assert.equal(d(driver).currentOffer, null);
});

test('the rider cancels while the driver is still confirming: the driver reads it in the claim', () => {
  const { world, rider, driver } = pair();
  world.claimDelay = (c, to) => (to === 'driver' && isMatched(c) ? 1000 : 0);
  driver.feed({ type: 'userAccept' });
  world.advance(2);
  rider.feed({ type: 'cancel' });
  world.advance(1);
  assert.equal(driver.status, 'searching');
  assert.equal(d(driver).notice, 'request_withdrawn');
});

test('the driver cancels while the rider is confirming: the rider searches on', () => {
  const { world, rider, driver } = pair();
  rider.claimFate = (purpose) => (purpose === 'match' ? 'lost' : 'ok');
  driver.feed({ type: 'userAccept' });
  world.advance(1);
  driver.feed({ type: 'cancel' });
  world.advance(1);
  assert.equal(driver.status, 'cancelled');
  assert.equal(rider.status, 'searching');
  assert.equal(rider.state!.notice, 'driver_withdrew');
  assert.equal(rider.state!.claimNo, 1);
});

// ─── after the match ───────────────────────────────────────────────────

test('after the match: each side listens to the partner only and sends its position every 20 s', () => {
  const { world, rider, driver } = matched();
  const onlyPositions = { discovery: false, accepts: false, peer: null, positions: true };
  assert.deepEqual(rider.listening, onlyPositions);
  assert.deepEqual(driver.listening, onlyPositions);
  const before = world.positionLog.length;
  world.advance(40);
  assert.equal(world.positionLog.length, before + 4);
  assert.ok(driver.state!.share!.partner && rider.state!.share!.partner);
});

test('cancel ends here at once, even offline; it goes out later and ends the other side', () => {
  const { world, rider, driver } = matched();
  driver.offline = true;
  driver.feed({ type: 'userEnd', kind: 'abort' });
  assert.equal(driver.status, 'ended');
  assert.equal(driver.orders.length, 1);
  assert.equal(rider.status, 'matched');
  world.advance(600);
  driver.offline = false;
  driver.flushOrders();
  world.advance(1);
  assert.equal(rider.status, 'ended');
  assert.equal(rider.state!.endReason, 'partner_aborted');
  assert.equal(rider.orders.length, 0, 'nothing is sent back');
});

test('done: both end; what is left is the picture of the match and nothing else', () => {
  const { world, rider, driver } = matched();
  world.advance(20);
  rider.feed({ type: 'userEnd', kind: 'done' });
  world.advance(1);
  assert.equal(rider.state!.endReason, 'self_done');
  assert.equal(driver.state!.endReason, 'partner_done');
  for (const p of [rider, driver]) {
    assert.deepEqual(timers(p.state!), []);
    assert.deepEqual([p.state!.seen, p.state!.newest, p.state!.oldCells], [[], {}, []]);
    assert.ok(p.state!.share!.partner && p.state!.share!.own, 'both positions stay on the picture');
    assert.deepEqual(p.listening, { discovery: false, accepts: false, peer: null, positions: false });
    assert.ok(p.actions.some((a) => a.type === 'destroy'));
  }
  assert.equal(d(driver).currentOffer?.pubkey, 'rider');
  rider.feed({ type: 'dismiss' });
  assert.ok(rider.actions.some((a) => a.type === 'discard'));
});

test('a position from somebody else or an end about another match changes nothing', () => {
  const { rider } = matched();
  const before = rider.state;
  rider.feed({ type: 'partnerEnd', sender: 'stranger', matchId: 'live-requester-rider', end: 'cancel' });
  rider.feed({ type: 'partnerEnd', sender: 'driver', matchId: 'another', end: 'cancel' });
  assert.deepEqual(rider.state, before);
});

test('quick replies are sent, then delivered', () => {
  const { world, rider, driver } = matched();
  driver.feed({ type: 'userPill', id: 'on_my_way' });
  world.advance(25);
  assert.equal(driver.state!.share!.pill!.status, 'arrived');
  assert.equal(rider.state!.share!.partnerPill!.id, 'on_my_way');
});

// ─── reload ────────────────────────────────────────────────────────────

test('reload while searching, while confirming and when matched: the session goes on', () => {
  const { world, rider, driver } = pair();
  rider.reload();
  driver.reload();
  world.advance(2);
  assert.equal(rider.status, 'searching');

  driver.claimFate = (purpose) => (purpose === 'confirm' ? 'lost' : 'ok');
  driver.feed({ type: 'userAccept' });
  world.advance(2);
  rider.reload();
  assert.equal(rider.status, 'confirming');
  driver.claimFate = () => 'ok';
  driver.reload();
  world.advance(3);
  assert.equal(rider.status, 'matched');
  assert.equal(driver.status, 'matched');
  rider.reload();
  driver.reload();
  world.advance(25);
  assert.equal(rider.status, 'matched');
  assert.equal(driver.status, 'matched');
});

/** A driver's claim as it reaches the rider, with whatever time the driver puts into the accept. */
const acceptClaim = (now: number, since: number, requestId = 'live-requester-rider') => ({
  type: 'counterpartClaim' as const,
  pubkey: 'x',
  requestId: 'live-provider-x',
  content: JSON.stringify({ ...DRIVER, status: 'searching' }),
  createdAt: now,
  expiresAt: now + 30,
  accept: { requestId, since },
});

test('the rider waits at most 60 s from now, whatever time the driver names', () => {
  const world = new SimWorld();
  const rider = world.peer('rider');
  rider.start('requester', RIDER);
  world.advance(1);
  rider.feed(acceptClaim(world.now, world.now + 900));
  assert.equal(rider.status, 'confirming');
  assert.equal(rider.state!.handshakeUntil, world.now + 60);
  world.advance(61);
  assert.equal(rider.status, 'searching');
  assert.deepEqual(r(rider).declined, ['x']);
});

test('a driver the rider failed with is not taken again in this search, but in the next one', () => {
  const world = new SimWorld();
  const rider = world.peer('rider');
  rider.start('requester', RIDER);
  world.advance(1);
  rider.feed(acceptClaim(world.now, world.now));
  world.advance(31);
  assert.equal(rider.status, 'searching');
  rider.feed(acceptClaim(world.now, world.now, 'live-requester-rider.1'));
  assert.equal(rider.status, 'searching');
  rider.feed({ type: 'cancel' });
  rider.start('requester', RIDER, '-again');
  world.advance(1);
  rider.feed(acceptClaim(world.now, world.now, 'live-requester-rider-again'));
  assert.equal(rider.status, 'confirming');
});

test('a "matched" of the rider stamped a few seconds before the accept still matches', () => {
  const { world, rider, driver } = pair();
  rider.deaf = true;
  world.advance(10);
  driver.feed({ type: 'userAccept' });
  const mine = { status: 'matched', winnerPubkey: 'driver', winnerOfferId: 'live-provider-driver' };
  driver.feed({ type: 'counterpartClaim', pubkey: 'rider', requestId: 'live-requester-rider', content: JSON.stringify({ ...RIDER, ...mine }), createdAt: world.now - 3, expiresAt: world.now + 57 });
  assert.equal(driver.status, 'matched');
});

test('the handshake window is 60 s', () => {
  assert.equal(liveTimings.handshakeSecs, 60);
});

// ─── accept: waiting to be sent ────────────────────────────────────────

test('an accept waits for time and network; the 60 s start when it is sent, not at the tap', () => {
  const { world, rider, driver } = pair();
  driver.noClock = true;
  const tapped = world.now;
  driver.feed({ type: 'userAccept' });
  assert.equal(driver.status, 'confirming', 'the screen changes with the tap');
  assert.equal(world.claimLog.filter(isAccept).length, 0);
  world.advance(20);
  assert.equal(driver.status, 'confirming');
  driver.noClock = false;
  world.advance(3);
  assert.equal(rider.status, 'matched');
  assert.equal(driver.status, 'matched');
  assert.ok(r(rider).attempt!.until >= tapped + 20 + 60, 'the window counts from the sending');
});

test('an accept that cannot go out in 30 s is given up; the rider is offered again', () => {
  const { world, rider, driver } = pair();
  driver.offline = true;
  driver.feed({ type: 'userAccept' });
  world.advance(29);
  assert.equal(driver.status, 'confirming');
  world.advance(2);
  assert.equal(driver.status, 'searching');
  assert.equal(driver.state!.notice, 'request_unavailable');
  assert.deepEqual(driver.state!.declined, []);
  driver.offline = false;
  world.advance(25);
  assert.equal(d(driver).currentOffer?.pubkey, 'rider');
  assert.equal(rider.status, 'searching');
});

test('an accept no relay confirmed does not put the rider on the list; a confirmed one without an answer does', () => {
  const unconfirmed = pair();
  unconfirmed.rider.deaf = true;
  unconfirmed.driver.claimFate = () => 'unconfirmed';
  unconfirmed.driver.feed({ type: 'userAccept' });
  unconfirmed.world.advance(31);
  assert.equal(unconfirmed.driver.status, 'searching');
  assert.deepEqual(unconfirmed.driver.state!.declined, []);

  const confirmed = pair();
  confirmed.rider.deaf = true;
  confirmed.driver.feed({ type: 'userAccept' });
  confirmed.world.advance(31);
  assert.equal(confirmed.driver.status, 'confirming', 'confirmed: the handshake has its full time');
  confirmed.world.advance(31);
  assert.equal(confirmed.driver.status, 'searching');
  assert.equal(confirmed.driver.state!.declined.length, 1);
});

test('while the accept waits, a withdrawn request ends it, and Stop Offering discards it', () => {
  const withdrawn = pair();
  withdrawn.driver.noClock = true;
  withdrawn.driver.feed({ type: 'userAccept' });
  withdrawn.rider.feed({ type: 'cancel' });
  withdrawn.world.advance(1);
  assert.equal(withdrawn.driver.status, 'searching');
  assert.equal(withdrawn.driver.state!.notice, 'request_withdrawn');
  assert.deepEqual(withdrawn.driver.state!.declined, []);

  const stopped = pair();
  stopped.driver.noClock = true;
  stopped.driver.feed({ type: 'userAccept' });
  stopped.driver.feed({ type: 'cancel' });
  stopped.driver.noClock = false;
  stopped.world.advance(40);
  assert.equal(stopped.world.claimLog.filter(isAccept).length, 0);
});

// ─── restart ───────────────────────────────────────────────────────────

const kinds = (actions: { type: string }[]) => actions.map((a) => a.type);
const copy = (s: LiveState): LiveState => JSON.parse(JSON.stringify(s));

test('restart: a lapsed search or offer is dropped, a running one goes on, a match never lapses', () => {
  const { world, rider, driver } = pair();
  for (const p of [rider, driver]) {
    assert.equal(restoreLive(copy(p.state!), world.now + 5).state.status, 'searching');
    assert.deepEqual(kinds(restoreLive(copy(p.state!), world.now + 3600).actions), ['destroy', 'discard']);
  }
  const m = matched();
  for (const p of [m.rider, m.driver]) assert.equal(restoreLive(copy(p.state!), m.world.now + 86_400).state.status, 'matched');
});

test('restart: an expired confirming is dropped; a rider still tells the driver that it did not stand', () => {
  const { world, rider, driver } = pair();
  // The driver does not hear the rider's answer: both are left confirming.
  world.claimDelay = (c, to) => (to === 'driver' && c.author === 'rider' ? 1000 : 0);
  driver.feed({ type: 'userAccept' });
  world.advance(1);
  assert.equal(rider.status, 'confirming');
  const later = restoreLive(copy(rider.state!), world.now + 120);
  assert.deepEqual(kinds(later.actions), ['order', 'destroy', 'discard']);
  assert.equal((later.actions[0] as any).order.kind, 'failed');
  assert.deepEqual(kinds(restoreLive(copy(driver.state!), world.now + 120).actions), ['destroy', 'discard']);
});

test('restart: an accept that was still waiting waits again; with the own offer lapsed it is dropped', () => {
  const { world, driver } = pair();
  driver.noClock = true;
  driver.feed({ type: 'userAccept' });
  const step = restoreLive(copy(driver.state!), world.now + 5);
  assert.equal(step.state.status, 'confirming');
  assert.deepEqual(kinds(step.actions), ['syncStore', 'sendAccept']);
  assert.deepEqual(kinds(restoreLive(copy(driver.state!), world.now + 120).actions), ['destroy', 'discard']);
});

test('given up without a validated time: no deadline is set from a time of 0; the next claim answer sets it', () => {
  const { world, driver } = pair();
  driver.noClock = true;
  driver.feed({ type: 'userAccept' });
  const claimNo = driver.state!.claimNo;
  const given = stepLive(copy(driver.state!), { type: 'acceptTimeout', claimNo }, null);
  assert.equal(given.state.status, 'searching');
  assert.equal(given.state.deadlines.expandAt, undefined);
  const answered = stepLive(given.state, { type: 'claimResult', purpose: 'revert', claimNo: given.state.claimNo, ok: false, expiresAt: 0 }, world.now);
  assert.equal(answered.state.deadlines.expandAt, world.now + answered.state.expandEverySecs);
  assert.equal(answered.state.expandLevel, driver.state!.expandLevel);
});

test('cancel and done both go through the outbox', () => {
  for (const kind of ['abort', 'done'] as const) {
    const { world, rider, driver } = matched();
    // Only the rider completes a ride.
    const [by, other] = kind === 'done' ? [rider, driver] : [driver, rider];
    by.offline = true;
    by.feed({ type: 'userEnd', kind });
    assert.equal(by.status, 'ended');
    assert.equal(by.orders.length, 1);
    by.offline = false;
    by.flushOrders();
    world.advance(1);
    assert.equal(other.status, 'ended');
  }
});

// ─── recognition marks and vibration ───────────────────────────────────

const vibrations = (p: SimPeer) => p.actions.filter((a) => a.type === 'vibrate').length;

test('the driver vibrates for each request that comes onto his screen and for the match; the rider for the match', () => {
  const world = new SimWorld();
  const rider = world.peer('rider');
  const driver = world.peer('driver');
  driver.start('provider', DRIVER);
  world.advance(1);
  assert.equal(vibrations(driver), 0, 'nobody is looking yet');

  rider.start('requester', RIDER);
  world.advance(1);
  assert.equal(vibrations(driver), 1, 'a new request');
  world.advance(15);
  assert.equal(vibrations(driver), 1, 'its renewals are not new');

  driver.feed({ type: 'userAccept' });
  world.advance(1);
  assert.equal(driver.status, 'matched');
  assert.equal(vibrations(driver), 2, 'and the match');
  assert.equal(vibrations(rider), 1, 'the rider: the match only');
});

test('a request that waited in the line vibrates when it comes onto the screen', () => {
  const world = new SimWorld();
  const first = world.peer('rider');
  const second = world.peer('rider2');
  const driver = world.peer('driver');
  driver.start('provider', DRIVER);
  first.start('requester', RIDER);
  second.start('requester', RIDER);
  world.advance(1);
  assert.equal(vibrations(driver), 1, 'the first one is on the screen, the second waits');

  driver.feed({ type: 'userReject' });
  assert.equal(vibrations(driver), 2, 'the second one comes up');
  driver.feed({ type: 'userReject' });
  assert.equal(vibrations(driver), 2, 'nothing comes up');
});

test('a request that moves up after a failed handshake vibrates too', () => {
  const world = new SimWorld();
  const first = world.peer('rider');
  const second = world.peer('rider2');
  const driver = world.peer('driver');
  driver.start('provider', DRIVER);
  first.start('requester', RIDER);
  second.start('requester', RIDER);
  world.advance(1);
  first.offline = true;

  driver.feed({ type: 'userAccept' });
  assert.equal(vibrations(driver), 1);
  world.advance(liveTimings.handshakeSecs + 1);
  assert.equal(driver.status, 'searching');
  assert.equal(vibrations(driver), 2, 'the second one comes up');
});

test('the matched rider gets the driver\'s vehicle with his position, the driver gets none of the rider', () => {
  const { world, rider, driver } = pair();
  driver.vehicle = { plate: 'ABC 123', color: 'red' };
  rider.devicePos = { lat: 10.3157, lon: 123.8854 };
  driver.devicePos = { lat: 10.3158, lon: 123.8855 };
  assert.equal(r(rider).share, null, 'nothing before the match');

  driver.feed({ type: 'userAccept' });
  world.advance(3);
  assert.equal(r(rider).status, 'matched');
  assert.deepEqual(r(rider).share!.partnerVehicle, { plate: 'ABC 123', color: 'red' });
  assert.equal(d(driver).share!.partnerVehicle, null);
  assert.equal(world.claimLog.some((c) => c.content.includes('ABC 123')), false, 'no claim carries it');
});
