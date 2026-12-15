// liveView: which screen the LIVE overlay shows for which record. No interface needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { airDistance, distanceLabel, liveMap, liveView } from '../src/live/liveView';
import type { LiveRecord } from '../src/orchestrator/appStore';
import { validatePositionPlaintext, validateEvent, POSITION_KIND, LIVE_KIND } from '../src/orchestrator/SharedValidationRules';
import { PICKUP_MAX_SHIFT_M, canOpenLocation, nextRouteStep, pickupAllowed, type RouteStep } from '../src/live/liveRoutePick';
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
  const none = liveView(record({ status: 'matched', share: { partnerVehicle: null, own: null, partner: null, pill: null, partnerPill: null } }), 1000)!;
  assert.equal(none.info, 'no position yet');
  assert.deepEqual(none.share!.pills.map((p) => p.id), ['waiting_here', 'be_there_shortly', 'different_spot']);

  const seen = liveView(record({ status: 'matched', share: { partnerVehicle: null, own: null, partner: { lat: 10.3, lon: 123.9, at: 960 }, pill: { id: 'waiting_here', status: 'sent' }, partnerPill: { id: 'on_my_way', at: 900 } } }), 1000)!;
  assert.equal(seen.info, 'seen 40 s ago');
  assert.equal(seen.share!.partnerPill, '“On my way” · 1 min ago');
  assert.deepEqual(seen.share!.pills.map((p) => p.mark), ['✓', null, null]);

  const arrived = liveView(record({ status: 'matched', share: { partnerVehicle: null, own: null, partner: null, pill: { id: 'waiting_here', status: 'arrived' }, partnerPill: null } }), 1000)!;
  assert.equal(arrived.share!.pills[0].mark, '✓✓');

  const driver = liveView(record({ role: 'provider', status: 'matched', share: { partnerVehicle: null, own: null, partner: null, pill: null, partnerPill: null } }), 0)!;
  assert.deepEqual(driver.share!.pills.map((p) => p.id), ['on_my_way', 'stuck_in_traffic', 'almost_there', 'i_am_here']);

  const noTime = liveView(record({ status: 'matched', share: { partnerVehicle: null, own: null, partner: { lat: 1, lon: 2, at: 960 }, pill: null, partnerPill: null } }), 0)!;
  assert.equal(noTime.info, null);

  // Pickup is the point the rider confirmed, wherever he stands now.
  const offer = { requestId: 'live-requester-1', content: { location: route, categoryId: 'person' } };
  const moved = liveView(record({ role: 'provider', status: 'matched', offer, share: { partnerVehicle: null, own: null, partner: { lat: 10.32, lon: 123.89, at: 986 }, pill: null, partnerPill: null } }), 1000)!;
  assert.equal(moved.info, 'Person · seen 14 s ago');
  assert.match(moved.navigate[0].url, new RegExp(`query=${route.from.latitude}%2C${route.from.longitude}$`));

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
    const values = action === 'search' ? { categoryId: 'person' } : { categoryIds: ['person'], plate: 'ABC 123' };
    assert.equal(isDetailsComplete(schema, values), false, `${action}: no vehicle yet`);
    assert.equal(isDetailsComplete(schema, { ...values, vehicle: 'car' }), true, `${action}: with a vehicle`);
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

test('map: the chosen route starts at the confirmed pickup, keyed by the destination, before and during the ride', () => {
  const chosen = liveMap(null, selection, 0);
  assert.deepEqual(chosen.route, { key: '10.33,123.9', from: route.from, to: route.to });
  assert.equal(chosen.partner, null);
  assert.deepEqual(liveMap(record({}), null, 0).route, chosen.route, 'same route after the submit');
  assert.deepEqual(liveMap(record({ status: 'cancelled' }), selection, 0).route, chosen.route);
  assert.deepEqual(liveMap(null, null, 0), { route: null, partner: null });
});

test('map: the driver sees the route of the request on screen, the rider only once matched', () => {
  const offer = { requestId: 'live-requester-1', content: { location: route } };
  const driver = (over: Partial<LiveRecord>) => liveMap(record({ role: 'provider', content: point, ...over }), null, 0);
  assert.equal(driver({ offer }).route?.key, 'live-requester-1');
  assert.deepEqual(driver({ offer }).route?.from, route.from);
  assert.equal(driver({ offer }).partner, null, 'no rider on the map before the match');
  assert.deepEqual(driver({ offer: null }), { route: null, partner: null });
});

test('map: from the match on the rings follow the other side, faded when old; the pickup stays', () => {
  const offer = { requestId: 'live-requester-1', content: { location: route } };
  const there = { latitude: 10.3, longitude: 123.9 };
  const driver = liveMap(record({ role: 'provider', content: point, offer, status: 'matched', share }), null, 1000);
  assert.deepEqual(driver.partner, { ...there, label: 'RIDER', stale: false });
  assert.deepEqual(driver.route?.from, route.from, 'the line stays at the pickup');

  const rider = (status: LiveRecord['status'], now: number) => liveMap(record({ status, share }), null, now);
  assert.deepEqual(rider('matched', 1000).partner, { ...there, label: 'DRIVER', stale: false });
  assert.deepEqual(rider('matched', 1000).route?.from, route.from, 'the line stays at the pickup');
  assert.equal(rider('matched', 2000).partner?.stale, true);
  assert.equal(rider('ended', 2000).partner?.stale, false);
});

test('a pickup is valid up to 50 m from the live position, not further', () => {
  const live = { latitude: 10.3, longitude: 123.9 };
  const metersPerDegree = airDistance(live, { latitude: live.latitude + 1, longitude: live.longitude });
  const at = (meters: number) => ({ latitude: live.latitude + meters / metersPerDegree, longitude: live.longitude });
  assert.equal(PICKUP_MAX_SHIFT_M, 50);
  assert.equal(pickupAllowed(live, live), true, 'on the live position');
  assert.equal(pickupAllowed(live, at(49)), true, 'inside');
  assert.equal(pickupAllowed(live, at(PICKUP_MAX_SHIFT_M - 0.01)), true, 'at the edge, just inside');
  assert.equal(pickupAllowed(live, at(PICKUP_MAX_SHIFT_M + 0.01)), false, 'at the edge, just outside');
  assert.equal(pickupAllowed(live, at(500)), false, 'the rider walked on');
});

test('route steps: pickup, then drop, then preview; a drop that is there skips its step', () => {
  const none = { hasDrop: false, fromPreview: false };
  const drop = { hasDrop: true, fromPreview: false };
  assert.equal(nextRouteStep('pickup', 'pickupUsed', none), 'picking');
  assert.equal(nextRouteStep('pickup', 'pickupUsed', drop), 'previewing');
  assert.equal(nextRouteStep('picking', 'dropUsed', drop), 'previewing');
  assert.equal(nextRouteStep('previewing', 'dropUsed', drop), 'previewing', 'no drop to use in the preview');
  assert.equal(nextRouteStep('previewing', 'movePickup', drop), 'pickup');
  assert.equal(nextRouteStep('picking', 'movePickup', none), 'pickup');
  assert.equal(nextRouteStep('previewing', 'moveDrop', drop), 'picking');
  assert.equal(nextRouteStep('pickup', 'dropUsed', drop), 'pickup', 'no drop while the pickup is placed');
  assert.equal(nextRouteStep('pickup', 'moveDrop', none), 'pickup');
  assert.equal(nextRouteStep('previewing', 'pickupUsed', drop), 'previewing');
});

test('route steps: Cancel and the close button go one step back, or stay where there is none', () => {
  const back = (step: RouteStep, hasDrop: boolean, fromPreview: boolean) => nextRouteStep(step, 'back', { hasDrop, fromPreview });
  assert.equal(back('pickup', false, false), 'pickup', 'the pickup at the start: nowhere to go, the dialog closes');
  assert.equal(back('pickup', true, false), 'pickup', 'the start with a drop that was there: the same');
  assert.equal(back('picking', false, false), 'pickup', 'the first drop goes back to the pickup');
  assert.equal(back('pickup', true, true), 'previewing', 'Move Pickup goes back to the preview');
  assert.equal(back('picking', true, true), 'previewing', 'Move Drop goes back to the preview');
  assert.equal(back('picking', true, false), 'pickup', 'a first drop that is only proposed goes back to the pickup');
  assert.equal(back('previewing', true, false), 'previewing', 'the preview closes the dialog');
  assert.equal(back('locating', false, false), 'locating');
  assert.equal(back('error', false, false), 'error');
});

test('the Location hex: opens, looks for the position again, or does nothing for a driver', () => {
  assert.equal(canOpenLocation(false, false, false), 'open', 'no LIVE: always');
  assert.equal(canOpenLocation(true, true, false), 'open');
  assert.equal(canOpenLocation(true, false, false), 'retry');
  assert.equal(canOpenLocation(true, false, true), 'retry');
  assert.equal(canOpenLocation(true, true, true), 'none', 'a driver has nothing to pick');
});

test('the driver must give a plate to offer rides; color and model are optional', () => {
  const model = DOMAINS.flatMap((d) => d.models).find((m) => m.id === 'ridehailing')!;
  const offer = detailsFor(model, 'offer');
  const values = { categoryIds: ['person'], vehicle: 'car' };
  assert.equal(isDetailsComplete(offer, values), false, 'no plate');
  assert.equal(isDetailsComplete(offer, { ...values, plate: '  ' }), false, 'a blank plate');
  assert.equal(isDetailsComplete(offer, { ...values, plate: 'ABC 123' }), true);
  assert.equal(isDetailsComplete(detailsFor(model, 'search'), { categoryId: 'person', vehicle: 'car' }), true, 'the rider gives none');
});

test('the vehicle in a position: plate, color and model, within their limits', () => {
  const ok = (v: unknown) => validatePositionPlaintext(JSON.stringify({ pos: null, vehicle: v }));
  const good = ok({ plate: 'ABC 123', color: 'red', model: 'Honda Click' });
  assert.equal(good.ok, true);
  assert.deepEqual((good as any).value.vehicle, { plate: 'ABC 123', color: 'red', model: 'Honda Click' });
  assert.equal(ok({ plate: 'ABC 123', color: '', model: '' }).ok, true);
  for (const bad of [{ plate: '', color: 'red', model: 'x' }, { plate: 'A'.repeat(17), color: '', model: '' }, { plate: 'A', color: 5, model: '' }, { plate: 'A', color: '', model: 'm'.repeat(41) }, 'ABC']) {
    assert.equal(ok(bad).ok, false, JSON.stringify(bad));
  }
});

test('distances: a label to 10 m, then km', () => {
  assert.equal(distanceLabel(804), '800 m');
  assert.equal(distanceLabel(4), '10 m');
  assert.equal(distanceLabel(1234), '1.2 km');
  assert.equal(distanceLabel(5000), '5 km');
  assert.equal(distanceLabel(12_400), '12 km');
  const d = airDistance({ latitude: 10, longitude: 123 }, { latitude: 10, longitude: 124 });
  assert.ok(Math.abs(d - 109_600) < 500, 'one degree of longitude at 10° is about 109.6 km');
});

test('Ride while the rider searches; Pickup and Ride for the driver\'s request', () => {
  const ride = distanceLabel(airDistance(route.from, route.to));
  assert.equal(liveView(record({}))!.distances, `Ride ${ride}`);

  const offer = { requestId: 'live-requester-1', content: { location: route, categoryId: 'person' } };
  const here = { latitude: 10.3157, longitude: 123.8954 };
  const v = liveView(record({ role: 'provider', location: here, offer }))!;
  assert.equal(v.distances, `Pickup ${distanceLabel(airDistance(here, route.from))} · Ride ${ride}`);
});

test('after the match the Pickup follows the live positions of both sides', () => {
  const ride = distanceLabel(airDistance(route.from, route.to));
  const rider = { lat: 10.3157, lon: 123.8854 };
  const driver = { lat: 10.3157, lon: 123.8954 };
  const gap = distanceLabel(airDistance({ latitude: driver.lat, longitude: driver.lon }, { latitude: rider.lat, longitude: rider.lon }));

  const share = { partnerVehicle: null, own: rider, partner: { ...driver, at: 990 }, pill: null, partnerPill: null };
  assert.equal(liveView(record({ status: 'matched', share }), 1000)!.distances, `Pickup ${gap} · Ride ${ride}`);
  // Before the driver's first position the rider sees the ride only.
  assert.equal(liveView(record({ status: 'matched', share: { ...share, partner: null } }), 1000)!.distances, `Ride ${ride}`);

  const offer = { requestId: 'live-requester-1', content: { location: route, categoryId: 'person' } };
  const asDriver = liveView(record({ role: 'provider', status: 'matched', offer, share: { ...share, own: driver, partner: { ...rider, at: 990 } } }), 1000)!;
  assert.equal(asDriver.distances, `Pickup ${gap} · Ride ${ride}`);
  // Before the rider's first position the driver measures to the pickup of the request.
  const before = liveView(record({ role: 'provider', status: 'matched', offer, share: { ...share, own: driver, partner: null } }), 1000)!;
  assert.equal(before.distances, `Pickup ${gap} · Ride ${ride}`);
});

test('the rider sees plate and vehicle after the match and can share the ride', () => {
  const vehicle = { plate: 'ABC 123', color: 'red', model: 'Honda Click' };
  const share = { partnerVehicle: null, own: null, partner: null, pill: null, partnerPill: null };

  const before = liveView(record({ status: 'matched', share }), 1_800_000_000)!;
  assert.equal(before.message, null);
  assert.equal(before.shareRide, null, 'nothing to share before the vehicle is known');

  const v = liveView(record({ status: 'matched', share: { ...share, partnerVehicle: vehicle } }), 1_800_000_000)!;
  assert.equal(v.message, 'ABC 123 · red Honda Click');
  assert.deepEqual(v.details, []);
  const lines = v.shareRide!.text.split('\n');
  assert.deepEqual([lines[0], lines[1], lines[2]], ['My ride', 'Vehicle: red Honda Click', 'Plate: ABC 123']);
  assert.equal(lines[3], 'Time: 2027-01-15 08:00 UTC', 'the validated time in UTC, not in the time zone of the device');
  assert.match(lines[4], /^PICKUP: https:\/\/www\.google\.com\/maps\/search\/\?api=1&query=10\.3157%2C123\.8854$/);
  assert.match(lines[5], /^DROP: .*query=10\.33%2C123\.9$/);
  assert.equal(
    v.shareRide!.note,
    "Share or copy your driver's vehicle and plate, the time, and your pickup and drop-off points with someone you trust. Your live position is not shared.",
  );
});

test('the driver can share the ride with his own vehicle and the route of the request', () => {
  const vehicle = { plate: 'XYZ 789', color: '', model: 'Vios' };
  const share = { partnerVehicle: null, own: null, partner: null, pill: null, partnerPill: null };
  const offer = { requestId: 'live-requester-1', content: { location: route, categoryId: 'person' } };
  const matched = (over: Partial<LiveRecord>) => liveView(record({ role: 'provider', status: 'matched', offer, share, ...over }), 1_800_000_000)!;

  const v = matched({ vehicle });
  const lines = v.shareRide!.text.split('\n');
  assert.deepEqual([lines[0], lines[1], lines[2]], ['My ride', 'Vehicle: Vios', 'Plate: XYZ 789']);
  assert.match(lines[4], /^PICKUP: .*query=10\.3157%2C123\.8854$/, 'the pickup of the request');
  assert.match(lines[5], /^DROP: .*query=10\.33%2C123\.9$/);
  assert.equal(
    v.shareRide!.note,
    'Share or copy your vehicle and plate, the time, and the pickup and drop-off points with someone you trust. Your live position is not shared.',
  );

  assert.equal(matched({}).shareRide, null, 'no vehicle on this device, nothing to share');
  assert.equal(matched({ vehicle: null }).shareRide, null);
});
