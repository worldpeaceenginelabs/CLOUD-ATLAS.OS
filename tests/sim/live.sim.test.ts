// The LIVE machines against each other in the simulated world (tests/sim/net.ts): fast, exact, with lost
// messages and time jumps. Tests marked KNOWN FLAW pin down today's behaviour that a later step changes on purpose.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SimWorld } from './net';
import { initLive, stepLive, LIVE_OUTBOX_RETRY_SECS, type DriverState, type OutboxEntry } from '../../src/orchestrator/liveMatch';

const RIDER = { location: { geometry: 'route', from: { latitude: 10.3157, longitude: 123.8854 }, to: { latitude: 10.33, longitude: 123.9 } } };
const DRIVER = { location: { geometry: 'point', point: { latitude: 10.3158, longitude: 123.8855 } } };

function pair() {
  const world = new SimWorld();
  const rider = world.peer('rider');
  const driver = world.peer('driver');
  rider.start('requester', RIDER);
  driver.start('provider', DRIVER);
  return { world, rider, driver };
}

const driverState = (p: { state: any }) => p.state as DriverState;

test('happy path: the driver accepts, both end matched', () => {
  const { world, rider, driver } = pair();
  world.advance(1);
  assert.ok(driverState(driver).currentOffer, 'the driver sees the rider');

  driver.feed({ type: 'userAccept' });
  world.advance(1);

  assert.equal(rider.status, 'matched');
  assert.equal(driver.status, 'matched');
  assert.equal(rider.state!.peerPubkey, 'driver');
  assert.equal(driver.state!.peerPubkey, 'rider');
  assert.equal(rider.wakeAt(), null, 'no deadline is left once matched');
  assert.equal(driver.wakeAt(), null);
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
  world.advance(9);
  assert.equal(rider.status, 'searching');
  assert.equal(rider.claimsPublished, 1);
  world.advance(1);
  assert.equal(rider.claimsPublished, 2, 'renewed at 55 s, before the 75 s lifetime is over');
  world.advance(9);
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

  const copy = JSON.parse(JSON.stringify(driver.state));
  const a = stepLive(driver.state!, { type: 'userAccept' }, world.now);
  const b = stepLive(copy, { type: 'userAccept' }, world.now);
  assert.deepEqual(b, a);

  const ta = stepLive(driver.state!, { type: 'tick' }, world.now + 100);
  const tb = stepLive(copy, { type: 'tick' }, world.now + 100);
  assert.deepEqual(tb, ta);
  void rider;
});

test('no validated time while accepting: nothing is sent and the driver can accept again', () => {
  const { world, driver } = pair();
  world.advance(1);
  driver.noClock = true;
  driver.feed({ type: 'userAccept' });

  assert.equal(driverState(driver).awaitingConfirmation, false);
  assert.equal(driver.state!.outbox.length, 0);
});

test('an accept message that no relay confirms: the driver is released and can accept again', () => {
  const { world, rider, driver } = pair();
  world.advance(1);
  world.dropDm = () => true;
  driver.feed({ type: 'userAccept' });

  assert.equal(driverState(driver).awaitingConfirmation, false);
  assert.ok(driverState(driver).currentOffer, 'the rider is still offered');
  assert.equal(rider.status, 'searching');

  world.dropDm = () => false;
  driver.feed({ type: 'userAccept' });
  world.advance(1);
  assert.equal(rider.status, 'matched');
});

test('the outbox: a failed send is tried again after the pause, and given up when the message has run out', () => {
  const started = initLive({ role: 'provider', model: 'ridehailing', content: DRIVER, ownPubkey: 'd', dTag: 'live-provider-d' });
  assert.ok('state' in started);
  const base = (started as any).state as DriverState;
  const entry: OutboxEntry = { id: 'm0', type: 'accept', to: 'r', requestId: 'req', attempts: 1, maxAttempts: 3, nextAt: null, expiresAt: 1000 + 75 };
  const s0: DriverState = { ...base, awaitingConfirmation: true, outbox: [entry], outboxSeq: 1 };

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
