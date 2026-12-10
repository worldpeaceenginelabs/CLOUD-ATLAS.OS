// liveView: which screen the LIVE overlay shows for which record. No interface needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { liveView } from '../src/live/liveView';
import type { LiveRecord } from '../src/orchestrator/appStore';

const route = { geometry: 'route', from: { latitude: 10.3157, longitude: 123.8854 }, to: { latitude: 10.33, longitude: 123.9 } };

const record = (over: Partial<LiveRecord>): LiveRecord => ({
  kind: 'live',
  id: 'live-x',
  role: 'requester',
  model: 'ridehailing',
  status: 'searching',
  location: { latitude: 10.3157, longitude: 123.8854 },
  content: { location: route },
  offer: null,
  awaitingConfirmation: false,
  notice: null,
  endReason: null,
  ending: null,
  ...over,
});

const labels = (v: ReturnType<typeof liveView>) => v!.buttons.map((b) => `${b.id}:${b.label}`);

test('rider searching: title, hint with the route, one cancel button', () => {
  const v = liveView(record({}))!;
  assert.equal(v.title, 'Waiting for Driver');
  assert.equal(v.indicator?.text, 'Looking for a driver nearby…');
  assert.equal(v.hint, '10.31570, 123.88540 → 10.33000, 123.90000');
  assert.deepEqual(labels(v), ['cancel:Cancel Request']);
});

test('rider matched, expired; a cancelled session shows nothing', () => {
  const matched = liveView(record({ status: 'matched' }))!;
  assert.equal(matched.title, 'Driver Accepted!');
  assert.equal(matched.safety, true);
  assert.deepEqual(matched.route, { pickup: '10.31570, 123.88540', drop: '10.33000, 123.90000' });
  assert.deepEqual(labels(matched), ['abort:Cancel Ride', 'finish:Ride Complete']);

  const expired = liveView(record({ status: 'expired' }))!;
  assert.equal(expired.title, 'No Driver Found');
  assert.deepEqual(labels(expired), ['again:Search Again', 'done:Close']);

  assert.equal(liveView(record({ status: 'cancelled' })), null);
});

test('driver without an offer listens and can stop', () => {
  const v = liveView(record({ role: 'provider', content: { location: { geometry: 'point', point: { latitude: 1, longitude: 2 } } } }))!;
  assert.equal(v.title, 'Offering Rides');
  assert.equal(v.indicator?.tone, 'driver');
  assert.deepEqual(labels(v), ['cancel:Stop Offering']);
});

test('driver with an offer: a card with route and two buttons; while confirming no buttons', () => {
  const offer = { requestId: 'live-requester-1', content: { location: route, description: 'two bags' } };

  const card = liveView(record({ role: 'provider', offer }))!;
  assert.equal(card.card?.title, 'New Ride Request');
  assert.deepEqual(card.details.map((d) => d.label), ['Note', 'Pickup', 'Drop']);
  assert.deepEqual(labels(card), ['reject:Decline', 'accept:Accept']);

  const confirming = liveView(record({ role: 'provider', offer, awaitingConfirmation: true }))!;
  assert.equal(confirming.indicator?.text, 'Confirming with rider…');
  assert.equal(confirming.indicator?.tone, 'busy');
  assert.deepEqual(confirming.buttons, []);
});

test('driver matched keeps the ride in view; no riders found', () => {
  const offer = { requestId: 'live-requester-1', content: { location: route } };
  const matched = liveView(record({ role: 'provider', status: 'matched', offer }))!;
  assert.equal(matched.title, 'Rider Matched!');
  assert.equal(matched.route?.drop, '10.33000, 123.90000');
  assert.equal(matched.safety, true);

  assert.equal(liveView(record({ role: 'provider', status: 'expired' }))!.title, 'No Riders Found');
});

test('after the match: ending shows who is being told; a failed delivery offers a retry and ends nothing', () => {
  const telling = liveView(record({ status: 'matched', ending: { kind: 'abort', failed: false } }))!;
  assert.equal(telling.indicator?.text, 'Telling the driver…');
  assert.deepEqual(labels(telling), []);

  const failed = liveView(record({ role: 'provider', status: 'matched', ending: { kind: 'done', failed: true } }))!;
  assert.match(failed.notice!, /rider could not be reached/);
  assert.deepEqual(labels(failed), ['retry:Try Again']);
});

test('ended and expired: the reason decides the text, a person is named only if he acted', () => {
  const byPartner = liveView(record({ status: 'ended', endReason: 'partner_aborted' }))!;
  assert.equal(byPartner.message, 'The driver cancelled the ride.');
  assert.deepEqual(labels(byPartner), ['again:Search Again', 'done:Close']);

  assert.equal(liveView(record({ role: 'provider', status: 'ended', endReason: 'partner_aborted' }))!.message, 'The rider cancelled the ride.');
  assert.equal(liveView(record({ status: 'ended', endReason: 'partner_done' }))!.message, 'The ride is complete.');
  assert.equal(liveView(record({ status: 'ended', endReason: 'self_aborted' }))!.message, 'You cancelled the ride.');
  assert.deepEqual(labels(liveView(record({ status: 'ended', endReason: 'self_done' }))!), ['done:Close']);

  assert.equal(liveView(record({ status: 'expired', endReason: 'no_one_nearby' }))!.message, 'No one nearby accepted your ride.');
  assert.equal(liveView(record({ status: 'expired', endReason: 'connection_lost' }))!.title, 'Connection Lost');
  const driver = liveView(record({ role: 'provider', status: 'expired', endReason: 'no_one_nearby' }))!;
  assert.deepEqual(labels(driver), ['again:Offer Again', 'done:Close']);
});

test('the driver is told why a request is gone', () => {
  const offer = { requestId: 'live-requester-1', content: { location: route } };
  assert.equal(liveView(record({ role: 'provider', offer, notice: 'request_withdrawn' }))!.notice, 'The rider withdrew the request.');
  assert.equal(liveView(record({ role: 'provider', notice: 'request_unavailable' }))!.notice, 'The request is no longer available.');
});
