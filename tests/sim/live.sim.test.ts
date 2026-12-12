// The LIVE machines against each other in the simulated world (tests/sim/net.ts): fast, exact, with lost
// messages, late messages and time jumps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SimWorld, type SimPeer } from './net';
import { initLive, searchCells, discoveryCells, claimTags, liveTimings, type DriverState, type LiveState, type RiderState } from '../../src/live/liveMatch';
import { cellsInParent, cells5x5, encode } from '../../src/orchestrator/geohash';

const route = { geometry: 'route', from: { latitude: 10.3157, longitude: 123.8854 }, to: { latitude: 10.33, longitude: 123.9 } };
const RIDER = { categoryId: 'person', anypay: ['money'], vehicleIds: ['motorbike', 'car'], location: route };
const DRIVER = { categoryIds: ['person'], anypay: ['money'], vehicleIds: ['motorbike'], location: { geometry: 'point', point: { latitude: 10.3158, longitude: 123.8855 } } };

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
const claimOf = (world: SimWorld, name: string, role: 'requester' | 'provider') => world.claims.get(`${name}/live-${role}-${name}`)!;

// ─── the handshake ─────────────────────────────────────────────────────

test('happy path: accept, rider matched-with-you, driver confirms, rider shows matched', () => {
  const { world, rider, driver } = pair();
  assert.ok(d(driver).currentOffer, 'the driver sees the rider');

  driver.feed({ type: 'userAccept' });
  world.advance(1);

  assert.equal(rider.status, 'matched');
  assert.equal(driver.status, 'matched');
  assert.ok(statuses(rider).includes('confirming'));
  assert.deepEqual(timers(rider.state!), ['positionAt']);
  assert.deepEqual(timers(driver.state!), ['positionAt']);
  assert.equal(r(rider).attempt!.code, '1234');

  const mine = JSON.parse(claimOf(world, 'rider', 'requester').content);
  assert.deepEqual([mine.status, mine.winnerPubkey, mine.winnerOfferId], ['matched', 'driver', 'live-provider-driver']);
  const his = JSON.parse(claimOf(world, 'driver', 'provider').content);
  assert.deepEqual([his.status, his.winnerPubkey, his.winnerRequestId], ['matched', 'rider', 'live-requester-rider']);

  const since = world.dms('accept')[0].createdAt!;
  for (const [name, role] of [['rider', 'requester'], ['driver', 'provider']] as const) {
    assert.equal(claimOf(world, name, role).expiresAt, since + 60, 'a matched claim ends with the handshake window');
  }
});

test('the rider shows matched only once the driver confirmed it', () => {
  const { world, rider, driver } = pair();
  driver.claimFate = (purpose) => (purpose === 'confirm' ? 'lost' : 'ok');
  driver.feed({ type: 'userAccept' });
  world.advance(20);
  assert.equal(driver.status, 'matched');
  assert.equal(rider.status, 'confirming');
});

test('the confirmation does not get through in 60 s: the rider searches on and the driver is brought back', () => {
  const { world, rider, driver } = pair();
  driver.claimFate = (purpose) => (purpose === 'confirm' ? 'lost' : 'ok');
  driver.feed({ type: 'userAccept' });
  const since = world.dms('accept')[0].createdAt!;
  world.advance(since + 59 - world.now);
  assert.equal(rider.status, 'confirming');
  world.advance(2);
  assert.equal(rider.status, 'searching');
  assert.equal(driver.status, 'searching', 'the stored "failed" reached the matched driver');
  assert.equal(d(driver).currentOffer?.pubkey, 'rider', 'and he sees the request again');
  assert.equal(world.dms('failed').length, 1);
});

test('the rider takes the first accept and rejects every other one at once; there is no waiting line', () => {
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
  assert.equal(d(b).accepting, null, 'b is free again at once');
  assert.ok(world.dms('abort').some((m) => m.from === 'rider' && m.to === 'b'));
});

test('an accept from somebody without a current offer is not taken and does not block a real one', () => {
  const { world, rider, driver } = pair();
  rider.feed({ type: 'dm', sender: 'stranger', eventId: 'x', createdAt: world.now, expiresAt: world.now + 60, message: { type: 'accept', requestId: 'live-requester-rider', offerId: 'nothing', code: '0000' } });
  assert.equal(rider.status, 'searching');
  driver.feed({ type: 'userAccept' });
  world.advance(1);
  assert.equal(rider.state!.peerPubkey, 'driver');
});

test('the match code is the same for every accept of a driver session', () => {
  const { world, rider, driver } = pair();
  world.dropDm = (m) => m.body.type === 'accept';
  driver.feed({ type: 'userAccept' });
  world.advance(1);
  assert.equal(d(driver).awaitingConfirmation, false);
  world.dropDm = () => false;
  driver.feed({ type: 'userAccept' });
  world.advance(1);
  assert.deepEqual(world.dms('accept').map((m) => m.body.code), ['1234', '1234']);
  assert.equal(r(rider).attempt!.code, d(driver).matchCode);
});

// ─── what fits ─────────────────────────────────────────────────────────

test('only claims with a common category, way to pay and vehicle are seen', () => {
  for (const [content, seen] of [
    [{ ...DRIVER, categoryIds: ['food', 'person'] }, true],
    [{ ...DRIVER, anypay: ['swap', 'money'] }, true],
    [{ ...DRIVER, categoryIds: ['food'] }, false],
    [{ ...DRIVER, anypay: ['free'] }, false],
    [{ ...DRIVER, vehicleIds: ['car'] }, true],
  ] as const) {
    const world = new SimWorld();
    const rider = world.peer('rider');
    const driver = world.peer('driver');
    rider.start('requester', RIDER);
    driver.start('provider', content as any);
    world.advance(2);
    assert.equal(!!d(driver).currentOffer, seen, JSON.stringify(content));
    assert.equal(Object.keys(r(rider).offers).length, seen ? 1 : 0);
  }
});

test('the vehicle decides: a rider only sees and is seen by drivers of a vehicle he named', () => {
  for (const [riderVehicles, driverVehicle, seen] of [
    [['motorbike'], 'motorbike', true],
    [['motorbike'], 'car', false],
    [['car'], 'motorbike', false],
    [['car'], 'car', true],
    [['motorbike', 'car'], 'motorbike', true],
    [['motorbike', 'car'], 'car', true],
  ] as const) {
    const world = new SimWorld();
    const rider = world.peer('rider');
    const driver = world.peer('driver');
    rider.start('requester', { ...RIDER, vehicleIds: [...riderVehicles] });
    driver.start('provider', { ...DRIVER, vehicleIds: [driverVehicle] } as any);
    world.advance(2);
    assert.equal(!!d(driver).currentOffer, seen, `${riderVehicles} / ${driverVehicle}`);
    assert.equal(Object.keys(r(rider).offers).length, seen ? 1 : 0, `${riderVehicles} / ${driverVehicle}`);
  }
});

test('every claim, the withdrawn one included, names category and way to pay', () => {
  const { world, rider } = pair();
  const expected = ['person:money:motorbike', 'person:money:car'];
  assert.deepEqual(claimOf(world, 'rider', 'requester').m, expected);
  assert.deepEqual(claimTags(rider.state!, 1).filter((t) => t[0] === 'm'), expected.map((v) => ['m', v]));
  rider.feed({ type: 'cancel' });
  assert.deepEqual(claimOf(world, 'rider', 'requester').m, expected);
});

test('a session without category, AnyPay or vehicle does not start', () => {
  for (const content of [{ location: route, anypay: ['money'], vehicleIds: ['car'] }, { location: route, categoryId: 'person', vehicleIds: ['car'] }, { location: route, categoryId: 'person', anypay: ['money'] }]) {
    const out = initLive({ role: 'requester', model: 'ridehailing', content, ownPubkey: 'x', dTag: 'x', matchCode: '1111' });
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

test('a request without a heartbeat disappears after 30 s and frees a waiting driver', () => {
  const { world, rider, driver } = pair();
  rider.deaf = true;
  rider.offline = true;
  driver.feed({ type: 'userAccept' });
  world.advance(31);
  assert.equal(d(driver).currentOffer, null);
  assert.equal(d(driver).accepting, null);
});

test('a rejected request is not shown again, and the rider is told', () => {
  const { world, driver } = pair();
  driver.feed({ type: 'userReject' });
  assert.equal(d(driver).currentOffer, null);
  assert.equal(world.dms('abort').length, 1);
  world.advance(45);
  assert.equal(d(driver).currentOffer, null, 'the heartbeat does not bring it back');
});

// ─── the 7 race cases ──────────────────────────────────────────────────

test('race 1: a rider cannot show matched after the driver gave up (60 s from the accept)', () => {
  const { world, rider, driver } = pair();
  // The rider's `matched` reaches the driver only after the window.
  world.claimDelay = (c) => (c.author === 'rider' && JSON.parse(c.content).status === 'matched' ? 61 : 0);
  driver.feed({ type: 'userAccept' });
  world.advance(90);
  assert.notEqual(rider.status, 'matched');
  assert.notEqual(driver.status, 'matched');
});

test('race 2: one saw the match and the other did not: back to searching on both sides', () => {
  const { world, rider, driver } = pair();
  rider.claimFate = (purpose) => (purpose === 'match' ? 'lost' : 'ok');
  driver.feed({ type: 'userAccept' });
  world.advance(90);
  assert.equal(driver.status, 'searching');
  assert.ok(!statuses(rider).includes('matched'));
});

test('race 2b: the "failed" of the rider is kept until it gets out', () => {
  const { world, rider, driver } = pair();
  driver.claimFate = (purpose) => (purpose === 'confirm' ? 'lost' : 'ok');
  driver.feed({ type: 'userAccept' });
  world.advance(5);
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

test('race 3: the search runs out while the accept is on its way: the claim is withdrawn, the driver is free', () => {
  const { world, rider, driver } = pair();
  rider.deaf = true;
  rider.state = { ...rider.state!, deadlines: { graceAt: world.now + 1 } };
  driver.feed({ type: 'userAccept' });
  world.advance(3);
  assert.equal(rider.status, 'expired');
  assert.equal(d(driver).accepting, null);
  assert.equal(d(driver).currentOffer, null);
});

test('race 4: a cancel in the same second as a position is newer than the position', () => {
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

test('race 6: a second Accept while one is running does nothing', () => {
  const { world, driver } = pair();
  world.dmDelay = () => 5;
  driver.feed({ type: 'userAccept' });
  driver.feed({ type: 'userAccept' });
  assert.equal(world.dms('accept').length, 1);
});

test('race 7: nothing is sent from a session that is over', () => {
  const { world, rider, driver } = matched();
  driver.feed({ type: 'userEnd', kind: 'done' });
  world.advance(1);
  assert.equal(rider.status, 'ended');
  const claims = driver.claimsPublished + rider.claimsPublished;
  const positions = world.positionLog.length;
  const messages = world.dmLog.length;
  for (const p of [driver, rider]) {
    p.feed({ type: 'tick' });
    p.feed({ type: 'userPill', id: p === driver ? 'on_my_way' : 'waiting_here' });
    p.feed({ type: 'userEnd', kind: 'abort' });
    p.feed({ type: 'cancel' });
  }
  world.advance(600);
  assert.equal(driver.claimsPublished + rider.claimsPublished, claims);
  assert.equal(world.positionLog.length, positions);
  assert.equal(world.dmLog.length, messages);
});

// ─── cancel during the handshake ───────────────────────────────────────

test('the rider cancels while confirming although the driver already shows matched: the driver searches on', () => {
  const { world, rider, driver } = pair();
  driver.claimFate = (purpose) => (purpose === 'confirm' ? 'lost' : 'ok');
  driver.feed({ type: 'userAccept' });
  world.advance(2);
  rider.feed({ type: 'cancel' });
  world.advance(1);
  assert.equal(rider.status, 'cancelled');
  assert.equal(driver.status, 'searching');
  assert.equal(d(driver).notice, 'request_withdrawn');
});

test('the driver cancels while the rider is not matched yet: the rider searches on', () => {
  const { world, rider, driver } = pair();
  world.dmDelay = () => 10;
  driver.feed({ type: 'userAccept' });
  driver.feed({ type: 'cancel' });
  world.advance(20);
  assert.equal(driver.status, 'cancelled');
  assert.equal(rider.status, 'searching');
});

// ─── after the match ───────────────────────────────────────────────────

test('after the match: each side listens to the partner only and sends its position every 20 s', () => {
  const { world, rider, driver } = matched();
  assert.deepEqual(rider.listening, { discovery: false, dm: 'partner', peer: null });
  assert.deepEqual(driver.listening, { discovery: false, dm: 'partner', peer: null });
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
    assert.deepEqual([p.state!.outbox, p.state!.seen, p.state!.oldCells], [[], [], []]);
    assert.ok(p.state!.share!.partner && p.state!.share!.own, 'both positions stay on the picture');
    assert.deepEqual(p.listening, { discovery: false, dm: null, peer: null });
    assert.ok(p.actions.some((a) => a.type === 'destroy'));
  }
  assert.equal(d(driver).currentOffer?.pubkey, 'rider');
  assert.deepEqual([r(rider).offers, r(rider).pending, r(rider).handled], [{}, [], []]);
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

test('the handshake window is 60 s', () => {
  assert.equal(liveTimings.handshakeSecs, 60);
});
