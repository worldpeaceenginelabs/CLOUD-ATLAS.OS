// liveView: which screen the LIVE overlay shows for which record. No interface needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { liveView } from '../src/live/liveView';
import type { LiveRecord } from '../src/orchestrator/appStore';
import { validatePositionPlaintext, validateEvent, POSITION_KIND, LIVE_POSITION_TTL_SECS } from '../src/orchestrator/SharedValidationRules';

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
  share: null,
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

test('matched: no position yet, then the position with its age from the validated time; the quick replies are the own side\'s', () => {
  const none = liveView(record({ status: 'matched', share: { partner: null, pill: null, partnerPill: null } }), 1000)!;
  assert.equal(none.share!.position, 'No position from the driver yet.');
  assert.deepEqual(none.share!.pills.map((p) => p.id), ['waiting_here', 'be_there_shortly', 'different_spot']);

  const seen = liveView(record({ status: 'matched', share: { partner: { lat: 10.3, lon: 123.9, at: 960 }, pill: { id: 'waiting_here', status: 'sent' }, partnerPill: { id: 'on_my_way', at: 900 } } }), 1000)!;
  assert.equal(seen.share!.position, 'Driver position: 10.30000, 123.90000 · 40 s ago');
  assert.equal(seen.share!.partnerPill, 'The driver: On my way · 1 min ago');
  assert.equal(seen.share!.pillStatus, 'Waiting here — ✓ Sent');

  const arrived = liveView(record({ status: 'matched', share: { partner: null, pill: { id: 'waiting_here', status: 'arrived' }, partnerPill: null } }), 1000)!;
  assert.equal(arrived.share!.pillStatus, 'Waiting here — ✓✓ Delivered');

  const driver = liveView(record({ role: 'provider', status: 'matched', share: { partner: null, pill: null, partnerPill: null } }), 0)!;
  assert.deepEqual(driver.share!.pills.map((p) => p.id), ['on_my_way', 'stuck_in_traffic', 'almost_there', 'i_am_here']);

  const noTime = liveView(record({ status: 'matched', share: { partner: { lat: 1, lon: 2, at: 960 }, pill: null, partnerPill: null } }), 0)!;
  assert.equal(noTime.share!.position, 'Driver position: 1.00000, 2.00000');

  const ending = liveView(record({ status: 'matched', ending: { kind: 'abort', failed: false }, share: { partner: null, pill: null, partnerPill: null } }), 1000)!;
  assert.deepEqual(ending.share!.pills, []);
});

test('the rules for a position event: the plaintext and the event', () => {
  assert.equal(validatePositionPlaintext('{"pos":{"lat":10.3,"lon":123.9},"pill":{"id":"on_my_way","seq":1},"ack":2}').ok, true);
  assert.equal(validatePositionPlaintext('{"pos":null}').ok, true);
  for (const bad of ['{"pos":{"lat":91,"lon":0}}', '{"pos":{"lat":"1","lon":0}}', '{"pill":{"id":"hello","seq":1}}', '{"pill":{"id":"on_my_way","seq":0}}', '{"ack":-1}', 'nope']) {
    assert.equal(validatePositionPlaintext(bad).ok, false, bad);
  }

  const created = 1_800_000_000;
  const hex = 'a'.repeat(64);
  const event = (over: object = {}) => ({
    id: 'x'.repeat(64), pubkey: 'b'.repeat(64), sig: 'c'.repeat(128), kind: POSITION_KIND, created_at: created, content: 'cipher',
    tags: [['p', hex], ['d', 'pos-live-requester-1'], ['expiration', String(created + LIVE_POSITION_TTL_SECS)]], ...over,
  });
  const ok = validateEvent(event() as any, { nowSecs: created + 5 });
  assert.equal(ok.ok, true);
  assert.equal((ok as any).value.matchId, 'live-requester-1');
  assert.equal(validateEvent(event({ tags: [['p', hex], ['d', 'live-requester-1'], ['expiration', String(created + LIVE_POSITION_TTL_SECS)]] }) as any, { nowSecs: created }).ok, false);
  assert.equal(validateEvent(event({ tags: [['p', hex], ['d', 'pos-x'], ['expiration', String(created + 5)]] }) as any, { nowSecs: created }).ok, false);
  assert.equal(validateEvent(event() as any, { nowSecs: created + LIVE_POSITION_TTL_SECS + 1 }).ok, false);
});
