// liveView: which screen the LIVE overlay shows for which record. No interface needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { liveMap, liveSignal, liveView } from '../src/live/liveView';
import { formatDistance } from '../src/shared/distance';
import { validatePositionPlaintext } from '../src/orchestrator/SharedValidationRules';
import type { LiveRecord } from '../src/orchestrator/appStore';
import { validatePositionPlaintext, validateEvent, POSITION_KIND, LIVE_KIND } from '../src/orchestrator/SharedValidationRules';
import { LIVE_POSITION_TTL_SECS } from '../src/live/liveTimings';
import { DOMAINS, RIDE_CARGO_CATEGORIES, detailsFor, isDetailsComplete, vehicleIdsOf } from '../src/hexmenu/domains';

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
  notice: null,
  endReason: null,
  matchCode: null,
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
  assert.deepEqual(matched.navigate, [], 'the rider does not navigate');
  assert.deepEqual(labels(matched), ['abort:Cancel', 'finish:Match Code']);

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
  const offer = { requestId: 'live-requester-1', content: { location: route, vehicleIds: ['motorbike', 'car'] } };

  const card = liveView(record({ role: 'provider', offer }))!;
  assert.equal(card.card?.title, 'New Ride Request');
  assert.deepEqual(card.details.map((d) => d.label), ['Vehicle', 'Pickup', 'Drop']);
  assert.equal(card.details[0].value, 'Motorbike, Car');
  assert.deepEqual(labels(card), ['reject:Decline', 'accept:Accept']);

  const confirming = liveView(record({ role: 'provider', offer, status: 'confirming' }))!;
  assert.equal(confirming.indicator?.text, 'Confirming with rider…');
  assert.equal(confirming.indicator?.tone, 'busy');
  assert.deepEqual(labels(confirming), ['cancel:Stop Offering']);
});

test('driver matched keeps the ride in view; no riders found', () => {
  const offer = { requestId: 'live-requester-1', content: { location: route } };
  const matched = liveView(record({ role: 'provider', status: 'matched', offer }))!;
  assert.equal(matched.title, 'Rider Matched!');
  assert.deepEqual(matched.navigate.map((n) => n.label), ['Pickup', 'Drop']);
  assert.match(matched.navigate[1].url, /search\/\?api=1&query=10\.33%2C123\.9$/);
  assert.equal(matched.safety, true);

  assert.equal(liveView(record({ role: 'provider', status: 'expired' }))!.title, 'No Riders Found');
});

test('match code: both buttons ask first; the code is shown with its question', () => {
  const v = liveView(record({ status: 'matched', matchCode: '0482' }))!;
  assert.deepEqual(v.confirm, { abort: { title: 'Cancel the ride?', code: null }, finish: { title: 'Do both codes match?', code: '0482' } });
});

const share = { own: { lat: 1, lon: 2 }, partner: { lat: 10.3, lon: 123.9, at: 960 }, pill: null, partnerPill: null };

test('ended: the match screen stays, frozen; only the driver can offer again', () => {
  const rider = liveView(record({ status: 'ended', endReason: 'partner_aborted', share }), 1000)!;
  assert.equal(rider.title, 'Ride cancelled');
  assert.equal(rider.message, 'The driver cancelled the ride.');
  assert.deepEqual(labels(rider), ['done:Close']);
  assert.equal(rider.info, null, 'no age that would go on counting');
  assert.deepEqual(rider.share!.pills, []);
  assert.deepEqual(rider.navigate, []);
  assert.equal(rider.confirm, null);

  const driver = liveView(record({ role: 'provider', status: 'ended', endReason: 'partner_done', share }))!;
  assert.equal(driver.title, 'Ride ended');
  assert.deepEqual(labels(driver), ['again:Offer Again', 'done:Close']);
});

test('after a cancelled ride the other side can be blocked, after "Sure"; after a completed one not', () => {
  const cancelled = { status: 'ended' as const, endReason: 'partner_aborted', peerPubkey: 'p', share };
  const rider = liveView(record(cancelled))!;
  assert.deepEqual(labels(rider), ['block:Block', 'done:Close']);
  assert.equal(rider.confirm!.block!.title, 'Block this driver for 90 days?');

  const own = liveView(record({ ...cancelled, role: 'provider', endReason: 'self_aborted' }))!;
  assert.deepEqual(labels(own), ['block:Block', 'again:Offer Again', 'done:Close']);

  const blocked = liveView(record({ ...cancelled, partnerBlocked: true }))!;
  assert.deepEqual(labels(blocked), ['done:Close']);
  assert.equal(blocked.notice, 'This driver is blocked for 90 days.');

  assert.deepEqual(labels(liveView(record({ ...cancelled, endReason: 'partner_done' }))), ['done:Close']);
});


test('expired: the reason decides the text', () => {
  assert.equal(liveView(record({ status: 'expired', endReason: 'no_one_nearby' }))!.message, 'No one nearby accepted your ride.');
  assert.equal(liveView(record({ status: 'expired', endReason: 'connection_lost' }))!.title, 'Connection Lost');
});

test('the driver is told why a request is gone', () => {
  const offer = { requestId: 'live-requester-1', content: { location: route } };
  assert.equal(liveView(record({ role: 'provider', offer, notice: 'request_withdrawn' }))!.notice, 'The rider withdrew the request.');
  assert.equal(liveView(record({ role: 'provider', notice: 'request_unavailable' }))!.notice, 'The request is no longer available.');
});

test('matched: no position yet, then the position with its age from the validated time; the quick replies are the own side\'s', () => {
  const none = liveView(record({ status: 'matched', share: { own: null, partner: null, pill: null, partnerPill: null } }), 1000)!;
  assert.equal(none.info, 'Ride 2.3 km · no position yet');
  assert.deepEqual(none.share!.pills.map((p) => p.id), ['waiting_here', 'be_there_shortly', 'different_spot']);

  const seen = liveView(record({ status: 'matched', share: { own: null, partner: { lat: 10.3, lon: 123.9, at: 960 }, pill: { id: 'waiting_here', status: 'sent' }, partnerPill: { id: 'on_my_way', at: 900 } } }), 1000)!;
  assert.equal(seen.info, 'Ride 2.3 km · seen 40 s ago');
  assert.equal(seen.share!.partnerPill, '“On my way” · 1 min ago');
  assert.deepEqual(seen.share!.pills.map((p) => p.mark), ['✓', null, null]);

  const arrived = liveView(record({ status: 'matched', share: { own: null, partner: null, pill: { id: 'waiting_here', status: 'arrived' }, partnerPill: null } }), 1000)!;
  assert.equal(arrived.share!.pills[0].mark, '✓✓');

  const driver = liveView(record({ role: 'provider', status: 'matched', share: { own: null, partner: null, pill: null, partnerPill: null } }), 0)!;
  assert.deepEqual(driver.share!.pills.map((p) => p.id), ['on_my_way', 'stuck_in_traffic', 'almost_there', 'i_am_here']);

  const noTime = liveView(record({ status: 'matched', share: { own: null, partner: { lat: 1, lon: 2, at: 960 }, pill: null, partnerPill: null } }), 0)!;
  assert.equal(noTime.info, 'Ride 2.3 km');

  // Pickup leads to where the rider is now, not to where he asked from.
  const offer = { requestId: 'live-requester-1', content: { location: route, categoryId: 'person' } };
  const moved = liveView(record({ role: 'provider', status: 'matched', offer, share: { own: null, partner: { lat: 10.32, lon: 123.89, at: 986 }, pill: null, partnerPill: null } }), 1000)!;
  assert.equal(moved.info, 'Person · seen 14 s ago');
  assert.match(moved.navigate[0].url, /search\/\?api=1&query=10\.32%2C123\.89$/);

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

test('claim rules: category and AnyPay tags are required and match the content; only a matched claim may end with the handshake', () => {
  const created = 1_800_000_000;
  const claim = (content: object, tags: string[][], life: number) => ({
    id: 'x'.repeat(64), pubkey: 'b'.repeat(64), sig: 'c'.repeat(128), kind: LIVE_KIND, created_at: created,
    content: JSON.stringify(content),
    tags: [['d', 'r'], ['t', 'need-ridehailing'], ['g', 'w3gv'], ...tags, ['expiration', String(created + life)]],
  }) as any;
  const judge = (e: any) => validateEvent(e, { nowSecs: created }).ok;
  const content = { status: 'searching', categoryId: 'person', anypay: ['money', 'swap'], vehicleIds: ['car'] };
  const tags = [['m', 'person:money:car'], ['m', 'person:swap:car']];

  assert.equal(judge(claim(content, tags, 30)), true);
  assert.equal(judge(claim(content, [], 30)), false, 'no m tag');
  assert.equal(judge(claim(content, [['m', 'person:money:car']], 30)), false, 'a way to pay is missing');
  assert.equal(judge(claim({ ...content, vehicleIds: ['car', 'motorbike'] }, tags, 30)), false, 'a vehicle is missing in the tags');
  assert.equal(judge(claim({ ...content, vehicleIds: undefined }, tags, 30)), false, 'no vehicle');
  assert.equal(judge(claim({ ...content, vehicleIds: ['bus'] }, [['m', 'person:money:bus'], ['m', 'person:swap:bus']], 30)), false, 'unknown vehicle');
  assert.equal(judge(claim({ ...content, categoryId: 'car' }, [['m', 'car:money:car'], ['m', 'car:swap:car']], 30)), false, 'unknown category');
  assert.equal(judge(claim(content, tags, 45)), false);
  assert.equal(judge(claim({ ...content, status: 'matched' }, tags, 45)), true);
  assert.equal(judge(claim({ ...content, status: 'matched' }, tags, 61)), false);
});

test('the vehicle: "both" stands for every vehicle, and without a choice the details are not complete', () => {
  assert.deepEqual(vehicleIdsOf('both'), ['motorbike', 'car']);
  assert.deepEqual(vehicleIdsOf('car'), ['car']);
  assert.deepEqual(vehicleIdsOf(undefined), []);
  assert.deepEqual(vehicleIdsOf('bus'), []);
  const model = DOMAINS.flatMap((d) => d.models).find((m) => m.id === 'ridehailing')!;
  for (const action of ['search', 'offer'] as const) {
    const schema = detailsFor(model, action);
    const values = action === 'search' ? { categoryId: 'person' } : { categoryIds: ['person'] };
    assert.equal(isDetailsComplete(schema, values), false, `${action}: no vehicle yet`);
    const plate = action === 'offer' ? { plate: 'ABC 1234' } : {};
    if (action === 'offer') assert.equal(isDetailsComplete(schema, { ...values, vehicle: 'car', plate: ' ' }), false, 'a driver: not without a plate');
    assert.equal(isDetailsComplete(schema, { ...values, ...plate, vehicle: 'car' }), true, `${action}: with a vehicle`);
  }
  assert.equal(detailsFor(model, 'search').description, undefined, 'the rider has no free text');
  assert.ok(RIDE_CARGO_CATEGORIES.find((c) => c.id === 'food')?.unavailable, 'food is on hold');
  assert.equal(RIDE_CARGO_CATEGORIES.some((c) => c.id === 'other'), false);
});

test('the end of a match: a position event that lives 30 minutes', () => {
  assert.equal(validatePositionPlaintext('{"pos":null,"end":"cancel"}').ok, true);
  assert.equal(validatePositionPlaintext('{"pos":null,"end":"maybe"}').ok, false);
});

test('a new ride from the menu: its title, the line, and how to leave or try again', () => {
  const waiting = liveView(null, 0, { role: 'provider', text: 'Connecting…', busy: true })!;
  assert.equal(waiting.title, 'Offering Rides');
  assert.deepEqual(waiting.indicator, { tone: 'busy', text: 'Connecting…' });
  assert.deepEqual(labels(waiting), ['cancel:Stop Offering']);

  const failed = liveView(null, 0, { role: 'requester', text: 'why', busy: false })!;
  assert.equal(failed.title, 'Waiting for Driver');
  assert.deepEqual(failed.indicator, { tone: 'error', text: 'why' });
  assert.deepEqual(labels(failed), ['again:Search Again', 'done:Close']);

  assert.equal(liveView(null), null);
});

test('"Offer Again": the ride that is over stays as it is, with one line more', () => {
  const over = record({ role: 'provider', status: 'ended', endReason: 'partner_aborted', peerPubkey: 'p' });
  const before = liveView(over)!;
  const during = liveView(over, 0, { role: 'provider', text: 'Connecting…', busy: true })!;
  assert.deepEqual(during, { ...before, indicator: { tone: 'busy', text: 'Connecting…' } });
  assert.deepEqual(labels(during), ['block:Block', 'again:Offer Again', 'done:Close']);
});

test('no relay during a ride: "Connecting…" in place of the line; not on a ride that is over', () => {
  for (const status of ['searching', 'confirming', 'matched'] as const) {
    assert.deepEqual(liveView(record({ status }), 0, null, true)!.indicator, { tone: 'busy', text: 'Connecting…' });
  }
  assert.equal(liveView(record({ status: 'expired' }), 0, null, true)!.indicator, null);
});

const selection = { from: route.from, to: route.to };
const point = { location: { geometry: 'point', point: route.from }, vehicleIds: ['motorbike'] };
const fix = { lat: 10.31, lon: 123.88 };

test('map: the chosen route starts at the rider, keyed by the destination, before and during the ride', () => {
  const chosen = liveMap(null, selection, fix, 0);
  assert.deepEqual(chosen.route, { key: '10.33,123.9', from: { latitude: 10.31, longitude: 123.88 }, to: route.to });
  assert.equal(chosen.ownLabel, 'PICKUP');
  assert.equal(chosen.partner, null);
  assert.equal(liveMap(record({}), null, fix, 0).route?.key, chosen.route!.key, 'same route after the submit');
  assert.equal(liveMap(record({ status: 'cancelled' }), selection, fix, 0).route?.key, chosen.route!.key);
  assert.deepEqual(liveMap(record({}), null, null, 0).route?.from, route.from, 'without a fix: as requested');
  assert.deepEqual(liveMap(null, null, fix, 0), { route: null, ownLabel: null, partner: null });
});

test('map: the driver sees the route of the request on screen with rings at its pickup', () => {
  const offer = { requestId: 'live-requester-1', content: { location: route } };
  const driver = (over: Partial<LiveRecord>) => liveMap(record({ role: 'provider', content: point, ...over }), null, fix, 0);
  assert.equal(driver({ offer }).route?.key, 'live-requester-1');
  assert.deepEqual(driver({ offer }).partner, { ...route.from, label: 'PICKUP', stale: false });
  assert.equal(driver({ offer }).ownLabel, null);
  assert.deepEqual(driver({ offer: null }), { route: null, ownLabel: null, partner: null });
});

test('map: from the match on the rings follow the other side, faded when old', () => {
  const offer = { requestId: 'live-requester-1', content: { location: route } };
  const there = { latitude: 10.3, longitude: 123.9 };
  const driver = liveMap(record({ role: 'provider', content: point, offer, status: 'matched', share }), null, fix, 1000);
  assert.deepEqual(driver.partner, { ...there, label: 'PICKUP', stale: false });
  assert.deepEqual(driver.route?.from, there, 'the line starts at the rider');

  const rider = (status: LiveRecord['status'], now: number) => liveMap(record({ status, share }), null, fix, now);
  assert.deepEqual(rider('matched', 1000).partner, { ...there, label: 'DRIVER', stale: false });
  assert.equal(rider('matched', 2000).partner?.stale, true);
  assert.equal(rider('ended', 2000).partner?.stale, false);
});

test('distances: written in meters below a kilometer, then in km', () => {
  assert.equal(formatDistance(803), '800 m');
  assert.equal(formatDistance(997), '1 km');
  assert.equal(formatDistance(5230), '5.2 km');
  assert.equal(formatDistance(23400), '23 km');
});

test('distances: ride for the rider while searching, pickup and ride on the request card and after the match', () => {
  const offer = { requestId: 'live-requester-1', content: { location: route } };
  assert.match(liveView(record({}))!.info!, /^Ride [\d.]+ km$/);
  const card = liveView(record({ role: 'provider', content: point, offer }), 0, null, false, fix)!;
  assert.match(card.info!, /^Pickup \d+ m · Ride [\d.]+ km$/);
  assert.match(liveView(record({ role: 'provider', content: point, offer }))!.info!, /^Ride /, 'without a position no pickup distance');
  assert.match(liveView(record({ status: 'matched', share }), 1000, null, false, fix)!.info!, /^Pickup [\d.]+ k?m · Ride [\d.]+ km · seen /);
  assert.equal(liveView(record({ status: 'ended', share }), 1000, null, false, fix)!.info, null);
});

test('signal: a new request for the driver and the match, nothing else', () => {
  const offer = (id: string) => ({ requestId: id, content: { location: route } });
  const driver = (over: Partial<LiveRecord>) => record({ role: 'provider', content: point, ...over });
  assert.equal(liveSignal(driver({}), driver({ offer: offer('a') })), true);
  assert.equal(liveSignal(driver({ offer: offer('a') }), driver({ offer: offer('a') })), false);
  assert.equal(liveSignal(driver({ offer: offer('a') }), driver({ offer: offer('b') })), true);
  assert.equal(liveSignal(record({ status: 'confirming' }), record({ status: 'matched' })), true);
  assert.equal(liveSignal(record({ status: 'matched' }), record({ status: 'matched' })), false);
  assert.equal(liveSignal(null, record({ status: 'matched' })), false, 'read back after a restart');
});

test('vehicle: the rider sees it after the match and can share the ride; over, it stays without the button', () => {
  const vehicle = { type: 'motorbike', plate: 'ABC 1234', color: 'Red', model: 'Honda Click' };
  const rider = (status: LiveRecord['status']) => liveView(record({ status, share: { ...share, vehicle } }), 1000, null, false, fix)!;
  const matched = rider('matched');
  assert.deepEqual(matched.vehicle, { name: 'Motorbike · Red Honda Click', plate: 'ABC 1234' });
  assert.match(matched.shareRide!, /Plate: ABC 1234\n/);
  assert.match(matched.shareRide!, /Drop: https:\/\/www\.google\.com\/maps/);
  assert.equal(rider('ended').vehicle!.plate, 'ABC 1234');
  assert.equal(rider('ended').shareRide, null);
  assert.equal(liveView(record({ status: 'matched', share }), 1000)!.shareRide, null, 'nothing to share before the vehicle is known');
  assert.equal(liveView(record({ role: 'provider', content: point, status: 'matched', share: { ...share, vehicle } }), 1000)!.vehicle, null);
});

test('vehicle: a position message carries it only complete, with a plate', () => {
  const read = (vehicle: unknown) => validatePositionPlaintext(JSON.stringify({ pos: null, vehicle }));
  const ok = { type: 'car', plate: 'ABC 1234', color: '', model: '' };
  assert.equal(read(ok).ok, true);
  assert.equal(read({ ...ok, plate: ' ' }).ok, false);
  assert.equal(read({ ...ok, plate: 'x'.repeat(17) }).ok, false);
  assert.equal(read({ ...ok, type: 'boat' }).ok, false);
});
