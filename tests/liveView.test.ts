// liveView: which screen the LIVE overlay shows for which record. No interface needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { liveMap, liveView } from '../src/live/liveView';
import { airDistance, distanceLabel } from '../src/hexmenu/Location';
import type { LiveRecord, ListingRecord } from '../src/orchestrator/appStore';
import { matchesSearch, searchFilter, segmentKey, type ListingSearch } from '../src/orchestrator/listingView';
import { LABEL, offerSearchValues } from '../src/orchestrator/SharedValidationRules';
import { linkMatches, parseDeepLinkPath } from '../src/shared/windowLock';
import { encode } from '../src/orchestrator/geohash';
import { validatePositionPlaintext, validateEvent, missingFields, POSITION_KIND, LIVE_KIND } from '../src/orchestrator/SharedValidationRules';
import { PICKUP_MAX_SHIFT_M, pickupAllowed } from '../src/live/liveRoutePick';
import { LIVE_POSITION_TTL_SECS } from '../src/live/liveTimings';
import { addLogLine, joinLog, logText, blacklistText, deviceText, outboxText, relayStateText, relayEventView, swarmDots, LOG_MAX_LINES, type DiagData } from '../src/live/liveDiag';
import { mapRecords } from '../src/orchestrator/appStore';
import { DOMAINS, RIDE_CARGO_CATEGORIES, detailsFor, changeMode, NO_SELECTION, type ModelConfig } from '../src/hexmenu/domains';
import { countryCodeOf, fixedPrice, parsePrice, rideQuote, withPriceMode } from '../src/live/livePrices';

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
  share: null,
  ...over,
});

const labels = (v: ReturnType<typeof liveView>) => v!.buttons.map((b) => `${b.id}:${b.label}`);

test('rider searching: title, no coordinates, one cancel button', () => {
  const v = liveView(record({}))!;
  assert.equal(v.title, 'Waiting for Driver');
  assert.equal(v.indicator?.text, 'Looking for a driver nearby…');
  assert.equal(v.keepOpen, 'Keep the app open until the match is made.');
  assert.deepEqual(labels(v), ['cancel:Cancel Request']);
});

test('rider matched, expired; a cancelled session shows nothing', () => {
  const matched = liveView(record({ status: 'matched' }))!;
  assert.equal(matched.title, 'Driver on the way');
  assert.ok(matched.safety);
  assert.deepEqual(matched.navigate, [], 'the rider does not navigate');
  assert.deepEqual(labels(matched), ['abort:Cancel'], 'nothing to confirm before the plate is there');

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
  const offer = { requestId: 'live-requester-1', content: { location: route, vehicle: 'motorbike', price: 27000, currency: 'VND' } };

  const card = liveView(record({ role: 'provider', offer }))!;
  assert.equal(card.title, 'New Ride Request');
  assert.deepEqual(card.details.map((d) => d.label), ['Vehicle', 'Price']);
  assert.deepEqual(card.details.map((d) => d.value), ['Motorbike', '27,000 VND']);
  assert.deepEqual(labels(card), ['reject:Decline', 'accept:Accept']);

  const confirming = liveView(record({ role: 'provider', offer, status: 'confirming' }))!;
  assert.equal(confirming.indicator?.text, 'Confirming with rider…');
  assert.equal(confirming.indicator?.tone, 'busy');
  assert.deepEqual(labels(confirming), ['cancel:Stop Offering']);
});

test('driver matched keeps the ride in view; no riders found', () => {
  const offer = { requestId: 'live-requester-1', content: { location: route } };
  const matched = liveView(record({ role: 'provider', status: 'matched', offer }))!;
  assert.equal(matched.title, 'Rider waiting');
  assert.deepEqual(matched.navigate.map((n) => n.label), ['Pickup', 'Drop']);
  assert.match(matched.navigate[1].url, /search\/\?api=1&query=10\.33%2C123\.9$/);
  assert.ok(matched.safety);

  assert.equal(liveView(record({ role: 'provider', status: 'expired' }))!.title, 'No Riders Found');
});

test('only the rider confirms the plate, and it is shown with its question', () => {
  const share = { partnerVehicle: { plate: 'ABC 123', color: '' }, own: null, partner: null, pill: null, partnerPill: null };
  const v = liveView(record({ status: 'matched', share }))!;
  assert.deepEqual(labels(v), ['finish:Check Vehicle', 'abort:Cancel']);
  assert.deepEqual(v.confirm!.finish, { title: 'Does the vehicle match?', plate: 'ABC 123', color: '' });
  assert.deepEqual(labels(liveView(record({ role: 'provider', status: 'matched', share }))), ['abort:Cancel']);
});

const share = { own: { lat: 1, lon: 2 }, partner: { lat: 10.3, lon: 123.9, at: 960 }, pill: null, partnerPill: null };

test('ended: the match screen stays, frozen; only the driver can offer again', () => {
  const rider = liveView(record({ status: 'ended', endReason: 'partner_aborted', share }), 1000)!;
  assert.equal(rider.title, 'Ride cancelled');
  assert.equal(rider.message, 'The driver cancelled the ride.');
  assert.deepEqual(labels(rider), ['done:Close']);
  assert.equal(rider.summary, null);
  assert.deepEqual(rider.share!.pills, []);
  assert.deepEqual(rider.navigate, []);
  assert.equal(rider.confirm, null);

  const driver = liveView(record({ role: 'provider', status: 'ended', endReason: 'partner_done', share }))!;
  assert.equal(driver.title, 'Ride Matching Ended');
  assert.equal(driver.message, 'Have a good ride.');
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
});

test('the driver is told why a request is gone', () => {
  const offer = { requestId: 'live-requester-1', content: { location: route } };
  assert.equal(liveView(record({ role: 'provider', offer, notice: 'request_withdrawn' }))!.notice, 'The rider withdrew the request.');
  assert.equal(liveView(record({ role: 'provider', notice: 'request_unavailable' }))!.notice, 'The request is no longer available.');
});

test('matched: no position yet, then the position with its age from the validated time; the quick replies are the own side\'s', () => {
  const none = liveView(record({ status: 'matched', share: { partnerVehicle: null, own: null, partner: null, pill: null, partnerPill: null } }), 1000)!;
  assert.match(none.summary!, /no position yet$/);
  assert.deepEqual(none.share!.pills.map((p) => p.id), ['waiting_here', 'be_there_shortly', 'different_spot']);

  const seen = liveView(record({ status: 'matched', share: { partnerVehicle: null, own: null, partner: { lat: 10.3, lon: 123.9, at: 960 }, pill: { id: 'waiting_here', status: 'sent' }, partnerPill: { id: 'on_my_way', at: 900 } } }), 1000)!;
  assert.match(seen.summary!, /seen 40 s ago$/);
  assert.equal(seen.share!.partnerPill, '“On my way” · 1 min ago');
  assert.deepEqual(seen.share!.pills.map((p) => p.mark), ['✓', null, null]);

  const arrived = liveView(record({ status: 'matched', share: { partnerVehicle: null, own: null, partner: null, pill: { id: 'waiting_here', status: 'arrived' }, partnerPill: null } }), 1000)!;
  assert.equal(arrived.share!.pills[0].mark, '✓✓');

  const driver = liveView(record({ role: 'provider', status: 'matched', share: { partnerVehicle: null, own: null, partner: null, pill: null, partnerPill: null } }), 0)!;
  assert.deepEqual(driver.share!.pills.map((p) => p.id), ['on_my_way', 'stuck_in_traffic', 'almost_there', 'i_am_here']);

  const noTime = liveView(record({ status: 'matched', share: { partnerVehicle: null, own: null, partner: { lat: 1, lon: 2, at: 960 }, pill: null, partnerPill: null } }), 0)!;
  assert.doesNotMatch(noTime.summary!, /seen/);

  // Pickup is the point the rider confirmed, wherever he stands now.
  const offer = { requestId: 'live-requester-1', content: { location: route, categoryId: 'person' } };
  const moved = liveView(record({ role: 'provider', status: 'matched', offer, share: { partnerVehicle: null, own: null, partner: { lat: 10.32, lon: 123.89, at: 986 }, pill: null, partnerPill: null } }), 1000)!;
  assert.match(moved.summary!, /^Pickup .* · Ride .* · seen 14 s ago$/);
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
    tags: [['d', 'r'], ['t', `need-ridehailing-${LABEL}`], ['g', 'w3gv'], ...tags, ['expiration', String(created + life)]],
  }) as any;
  const judge = (e: any) => validateEvent(e, { nowSecs: created }).ok;
  const content = { status: 'searching', categoryId: 'person', anypay: ['money', 'swap'], vehicle: 'car', price: 63000, currency: 'VND' };
  const tags = [['m', 'person:money:car'], ['m', 'person:swap:car']];

  assert.equal(judge(claim(content, tags, 30)), true);
  assert.equal(judge(claim(content, [], 30)), false, 'no m tag');
  assert.equal(judge(claim(content, [['m', 'person:money:car']], 30)), false, 'a way to pay is missing');
  assert.equal(judge(claim({ ...content, vehicle: 'motorbike' }, tags, 30)), false, 'the tags name another vehicle');
  assert.equal(judge(claim({ ...content, vehicle: undefined }, tags, 30)), false, 'no vehicle');
  assert.equal(judge(claim({ ...content, vehicle: 'bus' }, [['m', 'person:money:bus'], ['m', 'person:swap:bus']], 30)), false, 'unknown vehicle');
  assert.equal(judge(claim({ ...content, price: undefined }, tags, 30)), false, 'money without a price');
  assert.equal(judge(claim({ ...content, price: -1 }, tags, 30)), false, 'not a price');
  assert.equal(judge(claim({ ...content, currency: 'XXX' }, tags, 30)), false, 'unknown currency');
  assert.equal(judge(claim({ ...content, anypay: ['swap'] }, [['m', 'person:swap:car']], 30)), false, 'a price without money');
  assert.equal(judge(claim({ ...content, declines: ['x'] }, tags, 30)), false, 'only an offer declines');
  assert.equal(judge(claim({ ...content, categoryId: 'car' }, [['m', 'car:money:car'], ['m', 'car:swap:car']], 30)), false, 'unknown category');
  assert.equal(judge(claim(content, tags, 45)), false);
  assert.equal(judge(claim({ ...content, status: 'matched' }, tags, 45)), true);
  assert.equal(judge(claim({ ...content, status: 'matched' }, tags, 61)), false);
});

/** Whether the Details of this form are complete (location and AnyPay are their own steps). */
const detailsComplete = (model: ModelConfig, action: 'offer' | 'search', values: Record<string, unknown>) =>
  missingFields(model, action, values, null, null).every((field) => field === 'location' || field === 'anypay');

test('the vehicle: without a choice the details are not complete', () => {
  const model = DOMAINS.flatMap((d) => d.models).find((m) => m.id === 'ridehailing')!;
  for (const action of ['search', 'offer'] as const) {
    const values = action === 'search' ? { categoryId: 'person' } : { categoryIds: ['person'], plate: 'ABC 123' };
    assert.equal(detailsComplete(model, action, values), false, `${action}: no vehicle yet`);
    assert.equal(detailsComplete(model, action, { ...values, vehicle: 'car' }), true, `${action}: with a vehicle`);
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

test('no relay during a ride: "Connection lost. Trying again…" in place of the line; not on a ride that is over', () => {
  for (const status of ['searching', 'confirming', 'matched'] as const) {
    assert.deepEqual(liveView(record({ status }), 0, null, true)!.indicator, { tone: 'busy', text: 'Connection lost. Trying again…' });
  }
  assert.equal(liveView(record({ status: 'expired' }), 0, null, true)!.indicator, null);
});

test('the price: typed amounts, the fixed price of a country, and what a driver\'s Decline tells the rider', () => {
  for (const [typed, currency, price] of [
    ['27000', 'VND', 27000], ['27,000', 'VND', 27000], ['27.000', 'VND', 27000], ['1,234.50', 'USD', 1234.5], ['1.234,50', 'EUR', 1234.5],
    ['12,50', 'EUR', 12.5], ['1.500', 'KWD', 1.5], ['0.500', 'EUR', null], ['0', 'EUR', null], ['-5', 'EUR', null], ['12e3', 'EUR', null], ['', 'EUR', null],
  ] as const) {
    assert.equal(parsePrice(typed, currency), price, `${typed} ${currency}`);
  }
  assert.equal(fixedPrice('VN', 'motorbike', 4200), 27460);
  assert.equal(fixedPrice('VN', 'car', 1500), 30000);
  assert.equal(fixedPrice('DE', 'motorbike', 4200), null);
  assert.equal(countryCodeOf({ country_code: 'cn', 'ISO3166-2-lvl3': 'CN-HK' }), 'HK');

  const found = { state: 'found', code: 'VN' } as const;
  const fixed = rideQuote({ vehicle: 'motorbike', priceMode: 'fixed' }, 4200, found);
  // 4.2 km in a straight line are taken as 5.46 km of road.
  assert.deepEqual([fixed.price, fixed.currency], [32878, 'VND']);
  assert.equal(withPriceMode({ priceMode: 'fixed' }, 'own', fixed).price, '32878', 'the fixed price is there to be changed');
  assert.equal(rideQuote({ priceMode: 'fixed' }, null, found).problem, 'Choose your route first');

  const request = record({ content: { location: route, vehicle: 'car', price: 63000, currency: 'VND' }, declines: 2 });
  assert.equal(liveView(request)!.notice, '2 drivers have declined your request. To raise your price, tap Cancel Request and change it in Details.');
});

const selection = { from: route.from, to: route.to };
const point = { location: { geometry: 'point', point: route.from }, vehicle: 'motorbike' };
const fix = { lat: 10.31, lon: 123.88 };

test('map: the chosen route starts at the confirmed pickup, keyed by the destination, before and during the ride', () => {
  const chosen = liveMap(null, selection, 0);
  assert.deepEqual(chosen.route, { key: '10.33,123.9', from: route.from, to: route.to, circle: null, draft: false });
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

test('the driver must give a plate to offer rides; color is optional', () => {
  const model = DOMAINS.flatMap((d) => d.models).find((m) => m.id === 'ridehailing')!;
  const values = { categoryIds: ['person'], vehicle: 'car' };
  assert.equal(detailsComplete(model, 'offer', values), false, 'no plate');
  assert.equal(detailsComplete(model, 'offer', { ...values, plate: '  ' }), false, 'a blank plate');
  assert.equal(detailsComplete(model, 'offer', { ...values, plate: 'ABC 123' }), true);
  assert.equal(detailsComplete(model, 'search', { categoryId: 'person', vehicle: 'car' }), true, 'the rider gives none');
});

test('the vehicle in a position: plate and color, within their limits', () => {
  const ok = (v: unknown) => validatePositionPlaintext(JSON.stringify({ pos: null, vehicle: v }));
  const good = ok({ plate: 'ABC 123', color: 'red' });
  assert.equal(good.ok, true);
  assert.deepEqual((good as any).value.vehicle, { plate: 'ABC 123', color: 'red' });
  assert.equal(ok({ plate: 'ABC 123', color: '' }).ok, true);
  for (const bad of [{ plate: '', color: 'red' }, { plate: 'A'.repeat(17), color: '' }, { plate: 'A', color: 5 }, { plate: 'A', color: 'c'.repeat(25) }, 'ABC']) {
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
  assert.equal(liveView(record({}))!.summary, `Ride ${ride}`);

  const offer = { requestId: 'live-requester-1', content: { location: route, categoryId: 'person' } };
  const here = { latitude: 10.3157, longitude: 123.8954 };
  const v = liveView(record({ role: 'provider', location: here, offer }))!;
  assert.equal(v.summary, `Pickup ${distanceLabel(airDistance(here, route.from))} · Ride ${ride}`);
});

test('after the match the Pickup follows the live positions of both sides', () => {
  const ride = distanceLabel(airDistance(route.from, route.to));
  const rider = { lat: 10.3157, lon: 123.8854 };
  const driver = { lat: 10.3157, lon: 123.8954 };
  const gap = distanceLabel(airDistance({ latitude: driver.lat, longitude: driver.lon }, { latitude: rider.lat, longitude: rider.lon }));

  const share = { partnerVehicle: null, own: rider, partner: { ...driver, at: 990 }, pill: null, partnerPill: null };
  assert.ok(liveView(record({ status: 'matched', share }), 1000)!.summary!.startsWith(`Pickup ${gap} · Ride ${ride}`));
  // Before the driver's first position the rider sees the ride only.
  assert.ok(liveView(record({ status: 'matched', share: { ...share, partner: null } }), 1000)!.summary!.startsWith(`Ride ${ride}`));

  const offer = { requestId: 'live-requester-1', content: { location: route, categoryId: 'person' } };
  const asDriver = liveView(record({ role: 'provider', status: 'matched', offer, share: { ...share, own: driver, partner: { ...rider, at: 990 } } }), 1000)!;
  assert.ok(asDriver!.summary!.startsWith(`Pickup ${gap} · Ride ${ride}`));
  // Before the rider's first position the driver measures to the pickup of the request.
  const before = liveView(record({ role: 'provider', status: 'matched', offer, share: { ...share, own: driver, partner: null } }), 1000)!;
  assert.ok(before!.summary!.startsWith(`Pickup ${gap} · Ride ${ride}`));
});

test('the rider sees plate and vehicle after the match and can share the ride', () => {
  const vehicle = { plate: 'ABC 123', color: 'red' };
  const share = { partnerVehicle: null, own: null, partner: null, pill: null, partnerPill: null };

  const before = liveView(record({ status: 'matched', share }), 1_800_000_000)!;
  assert.equal(before.confirm!.finish, undefined);
  assert.equal(before.shareRide, null, 'nothing to share before the vehicle is known');

  const v = liveView(record({ status: 'matched', share: { ...share, partnerVehicle: vehicle } }), 1_800_000_000)!;
  assert.match(v.summary!, /no position yet$/);
  assert.equal(v.confirm!.finish!.color, 'red');
  assert.deepEqual(v.details, []);
  const lines = v.shareRide!.split('\n');
  assert.deepEqual([lines[0], lines[1], lines[2]], ['My ride', 'Color: red', 'Plate: ABC 123']);
  assert.equal(lines[3], 'Time: 2027-01-15 08:00 UTC', 'the validated time in UTC, not in the time zone of the device');
  assert.match(lines[4], /^PICKUP: https:\/\/www\.google\.com\/maps\/search\/\?api=1&query=10\.3157%2C123\.8854$/);
  assert.match(lines[5], /^DROP: .*query=10\.33%2C123\.9$/);
  assert.equal(v.safety!.check, 'Tap Check Vehicle. Plate and color must match.');
  assert.match(v.safety!.photo, /photo of your driver .* Your live position is not shared\.$/);
});

test('the driver can share the ride with his own vehicle and the route of the request', () => {
  const vehicle = { plate: 'XYZ 789', color: '' };
  const share = { partnerVehicle: null, own: null, partner: null, pill: null, partnerPill: null };
  const offer = { requestId: 'live-requester-1', content: { location: route, categoryId: 'person' } };
  const matched = (over: Partial<LiveRecord>) => liveView(record({ role: 'provider', status: 'matched', offer, share, ...over }), 1_800_000_000)!;

  const v = matched({ vehicle });
  const lines = v.shareRide!.split('\n');
  assert.deepEqual([lines[0], lines[1]], ['My ride', 'Plate: XYZ 789'], 'no color, no line');
  assert.match(lines[3], /^PICKUP: .*query=10\.3157%2C123\.8854$/, 'the pickup of the request');
  assert.match(lines[4], /^DROP: .*query=10\.33%2C123\.9$/);
  assert.equal(v.safety!.check, null, 'only the rider checks the vehicle');
  assert.match(v.safety!.photo, /photo of your rider /);

  assert.equal(matched({}).shareRide, null, 'no vehicle on this device, nothing to share');
  assert.equal(matched({ vehicle: null }).shareRide, null);
});

// ─── The listing search and what a link means ───

const HERE = { latitude: 10.3157, longitude: 123.8854 };
const AIRPORT = { latitude: 10.3075, longitude: 123.979 };
const FAR = { latitude: 11.0, longitude: 124.6 };

const rideOffer = (over: Record<string, unknown> = {}): ListingRecord => ({
  kind: 'listing', id: 'a'.repeat(64) + ':listing-0', author: 'a'.repeat(64), dTag: 'listing-0', uid: '11111111-1111-4111-8111-111111111111',
  eventId: 'e', createdAt: 1, expiresAt: 2, domain: 'move', model: 'route_sharing', location: HERE,
  content: {
    title: 'To the airport', categoryIds: ['person'], anypay: ['free', 'share'], date: '2027-01-15T18:00:00+07:00',
    interactionMode: 'in_person', location: { geometry: 'route', from: HERE, to: AIRPORT }, ...over,
  },
}) as ListingRecord;

const search = (over: Record<string, unknown> = {}, scope: 'nearby' | 'wider' = 'nearby'): ListingSearch => ({
  mode: 'map', model: 'route_sharing', scope,
  cell5: encode(HERE.latitude, HERE.longitude, 5), cell4: encode(HERE.latitude, HERE.longitude, 4),
  content: { categoryIds: ['person'], anypay: ['share'], location: { geometry: 'route', from: HERE, to: AIRPORT }, ...over },
});

test('search: a shared AnyPay method is enough, none is not', () => {
  assert.equal(matchesSearch(rideOffer(), search()), true);
  assert.equal(matchesSearch(rideOffer(), search({ anypay: ['zerodollar'] })), false);
});

test('search: the destination must lie in the same cell, the wider search takes the larger one', () => {
  const near = { latitude: AIRPORT.latitude + 0.06, longitude: AIRPORT.longitude };
  const nearby = { location: { geometry: 'route', from: HERE, to: near } };
  assert.equal(matchesSearch(rideOffer(), search(nearby)), false);
  assert.equal(matchesSearch(rideOffer(), search(nearby, 'wider')), true);
  assert.equal(matchesSearch(rideOffer(), search({ location: { geometry: 'route', from: HERE, to: FAR } }, 'wider')), false);
});

test('search: without a date every one, with a date only that day', () => {
  assert.equal(matchesSearch(rideOffer(), search({ day: '2027-01-15' })), true);
  assert.equal(matchesSearch(rideOffer(), search({ day: '2027-01-16' })), false);
});

test('search: the relays are asked with three tag filters, and every criterion is part of what counts as loaded', () => {
  const filter = searchFilter(search({ day: '2027-01-15' }));
  assert.equal(Object.keys(filter).filter((key) => key.startsWith('#')).length, 3);
  assert.ok((filter['#m'] as string[]).every((value) => offerSearchValues(rideOffer().content).includes(value)));
  const keys = [search(), search({ anypay: ['free'] }), search({ day: '2027-01-15' }), search({}, 'wider')].map((s) => segmentKey(s));
  assert.equal(new Set(keys).size, keys.length);
});

test('a link names author, slot and random number; another entry on the slot is not what it means', () => {
  const record = rideOffer();
  const link = parseDeepLinkPath(`/move/${record.author}/listing-0/${record.uid}`)!;
  assert.equal(linkMatches(link, record), true);
  assert.equal(linkMatches(link, { ...record, uid: '22222222-2222-4222-8222-222222222222' }), false);
  assert.equal(linkMatches({ ...link, domain: 'food' }, record), false);
  assert.equal(parseDeepLinkPath(`/move/${record.author}/listing-10/${record.uid}`), null);
  assert.equal(parseDeepLinkPath(`/move/${record.author}/listing-0`), null);
});

// ─── Diagnosis: what the window shows and the file holds ───

const device: DiagData = { listings: [], missions: [], blacklist: [], blockNotes: [], blockAreas: [], relayBlocks: [], relays: [], orders: [], outboxNotes: [] };

test('log: the same line is counted, 1,000 lines stay, lines from before loading go after the stored ones', () => {
  let lines = addLogLine(addLogLine([], 1_800_000_000, 'a'), 1_800_000_001, 'a');
  assert.deepEqual(lines, [{ seq: 1, time: 1_800_000_001, text: 'a', count: 2 }]);
  assert.equal(logText(lines), '2027-01-15 08:00:01 UTC  a (2x)');

  for (let i = 0; i < LOG_MAX_LINES + 5; i++) lines = addLogLine(lines, null, `line ${i}`);
  assert.equal(lines.length, LOG_MAX_LINES);

  const joined = joinLog(lines, addLogLine([], null, 'new'));
  assert.equal(joined.length, LOG_MAX_LINES);
  assert.equal(joined.at(-1)!.seq, lines.at(-1)!.seq + 1);
});

test('blacklist: authors, listings and missions apart, from where, counts per reason, full keys and events', () => {
  const event = { id: 'e', pubkey: 'b'.repeat(64), created_at: 1, kind: 30078, tags: [], content: 'x'.repeat(70_000), sig: 's' };
  const listing = `${'c'.repeat(64)}:listing-3:uid`;
  const mission = `${'c'.repeat(64)}:mission-1:uid`;
  const text = blacklistText({
    ...device,
    blacklist: [
      { pubkey: 'a'.repeat(64), at: 10, expiresAt: 20 },
      { pubkey: 'b'.repeat(64), at: 11, expiresAt: 21 },
      { pubkey: listing, at: 12, expiresAt: 22 },
      { pubkey: mission, at: 13, expiresAt: 23 },
    ],
    blockNotes: [
      { pubkey: 'a'.repeat(64), at: 10, reason: 'blocked by the user' },
      { pubkey: 'b'.repeat(64), at: 11, reason: 'bad rule', event, decrypted: 'secret text' },
    ],
    blockAreas: [{ pubkey: 'a'.repeat(64), area: 'Live' }],
  });
  assert.ok(
    text.startsWith(
      [
        'Blocked authors: 2',
        '  from Listings: 1',
        '  from Live: 1',
        '  by the app: 1',
        '    1 x bad rule',
        '  by you: 1',
        'Blocked listings: 1',
        'Blocked missions: 1',
        '',
        'Newest 2 blocked authors:',
        '',
        `${'b'.repeat(64)}\nfrom: Listings\nreason: bad rule`,
      ].join('\n'),
    ),
  );
  assert.ok(text.includes(`${'a'.repeat(64)}\nfrom: Live\nreason: blocked by the user`));
  assert.ok(text.includes(`Newest 1 blocked listings:\n\n${listing}\nreason: blocked by the user`));
  assert.ok(text.includes(`Newest 1 blocked missions:\n\n${mission}\nreason: blocked by the user`));
  assert.ok(text.includes(JSON.stringify(event)));
  assert.ok(text.includes('decrypted: secret text'));
});

test('device, outbox and relays as text', () => {
  const data: DiagData = {
    ...device,
    listings: [{ author: 'me', model: 'ridesharing' } as any, { author: 'you', model: 'ridesharing' } as any],
    relays: [{ url: 'wss://x', strikes: 1, errorAt: 100, sendAt: null }],
    orders: [
      { kind: 'rollback', id: 'r', from: 'me', held: true, title: 'Dinner', event: { created_at: 100, tags: [['d', 'listing-0']] } as any },
      { kind: 'cancel', id: 'c', from: 'me', to: 'peer', requestId: 'q', relays: ['wss://x'], notBefore: 0 },
    ],
    outboxNotes: [{ id: 'c', since: 100 }],
  };
  assert.match(deviceText(data, 'me', { role: 'requester', keys: ['k'] }), /Listings on this device: 2 \(own: 1\)\n  ridesharing: 2[\s\S]*Drivers seen.*: 1/);
  assert.match(outboxText(data, 'me'), /Rollback of “Dinner” \(listing-0\)\n  waits for: the publish to finish\n  since: 1970-01-01 00:01:40 UTC/);
  assert.match(outboxText(data, 'me'), /Ride message “cancel” to peer\n  waits for: .*\n  since: 1970-01-01 00:01:40 UTC/);
  assert.match(relayStateText(data, 101), /wss:\/\/x \| errors: 1 .* paused/);
  assert.equal(outboxText('not readable', 'me'), 'not readable');
});

test('log: a "Connected" line is counted wherever it stands and moves to the end', () => {
  let lines = addLogLine([], 1, 'Connected: a');
  lines = addLogLine(lines, 2, 'Lost: a');
  lines = addLogLine(lines, 3, 'Connected: a');
  assert.deepEqual(lines, [{ seq: 2, time: 2, text: 'Lost: a', count: 1 }, { seq: 3, time: 3, text: 'Connected: a', count: 2 }]);

  const joined = joinLog(lines, addLogLine([], 4, 'Connected: a'));
  assert.deepEqual(joined.map((l) => [l.text, l.count]), [['Lost: a', 1], ['Connected: a', 3]]);
});

test('blacklist: entries of the same second stand in the reverse of the order in which they are dropped', () => {
  const entry = (pubkey: string) => ({ pubkey: pubkey.repeat(64), at: 10, expiresAt: 20 });
  const text = blacklistText({ ...device, blacklist: [entry('c'), entry('d')] });
  assert.ok(text.indexOf('d'.repeat(64)) < text.indexOf('c'.repeat(64)));
});

test('relay events: how many of the own relays have one, and when the missing ones are sent', () => {
  const data: DiagData = {
    ...device,
    relays: [
      { url: 'wss://b', strikes: 0, errorAt: 0, sendAt: 200 },
      { url: 'wss://c', strikes: 1, errorAt: 100, sendAt: 150 },
    ],
  };
  const events = { asking: false, found: { 'wss://a': 2, 'wss://other': 1 }, note: '' };
  const view = relayEventView(events, data, ['wss://c', 'wss://b', 'wss://a', 'wss://d'], 101);

  assert.deepEqual(view.totals.map(([, n]) => n), [4, 1, 3]);
  assert.deepEqual(view.rows, [
    ['b', '0', '1970-01-01 00:03:20 UTC'],
    ['c', '0', 'paused'],
    ['d', '0', 'not planned'],
    ['a', '2', '-'],
  ]);
});

test('swarm map: every geohash once, the own one apart, an area at its middle, expired records left out', () => {
  const cell = (lat: number, lon: number) => encode(lat, lon, 4);
  const data: DiagData = {
    ...device,
    listings: [
      { expiresAt: 200, location: { latitude: 10.31, longitude: 123.88 } },
      { expiresAt: 50, location: { latitude: -30, longitude: 20 } },
      { expiresAt: 200, location: null },
    ] as any,
    missions: [{ expiresAt: 200, location: { kind: 'area', west: 179, east: -179, south: 0, north: 2 } }] as any,
  };
  const beacon = (geohash: string) => ({ geohash, createdAt: 1 });
  const swarm = {
    live: [cell(21, 105)],
    beacons: { a: beacon(cell(10.31, 123.88)), b: beacon(cell(52.52, 13.4)) },
    scanning: false,
    note: '',
  };

  const dots = swarmDots(data, swarm, { lat: 52.52, lon: 13.4 }, 100);
  assert.equal(cell(dots.own!.lat, dots.own!.lon), cell(52.52, 13.4));
  assert.deepEqual(dots.others.map((d) => cell(d.lat, d.lon)).sort(), [cell(10.31, 123.88), cell(21, 105), cell(1, 180)].sort());
  assert.equal(swarmDots('not readable', swarm, null, 100).own, null);
});

// ─── The map and the menu ───

test('map: what is visible follows the menu and a running ride; what is open stays', () => {
  const record = (kind: string, id: string, author: string) => ({ kind, id, author });
  const ids = (over: Record<string, unknown>, menu: Record<string, boolean> = {}) =>
    mapRecords({
      ownPubkey: 'me',
      selectedId: null,
      live: null,
      liveStart: null,
      menuOnMap: { live: false, listings: false, route: null, pin: null, ...menu },
      listings: { a: record('listing', 'a', 'me'), b: record('listing', 'b', 'you') },
      missions: { c: record('mission', 'c', 'me'), d: record('mission', 'd', 'you') },
      ...over,
    } as any).map((r) => r.id);

  assert.deepEqual(ids({}), ['a', 'c', 'd'], 'nothing chosen or NEXT');
  assert.deepEqual(ids({}, { listings: true }), ['a', 'b'], 'LISTINGS');
  assert.deepEqual(ids({}, { live: true }), ['a'], 'LIVE chosen');
  assert.deepEqual(ids({ live: {} }, { listings: true }), ['a'], 'a ride running');
  assert.deepEqual(ids({ liveStart: {} }), ['a'], 'a ride on its way');
  assert.deepEqual(ids({ selectedId: 'd' }, { listings: true }), ['a', 'b', 'd'], 'an open mission stays');
  assert.deepEqual(ids({ selectedId: 'b' }), ['a', 'b', 'c', 'd'], 'an open listing stays');
});

test('menu: what was chosen under LISTINGS comes back with it, other modes start empty', () => {
  const chosen = { ...NO_SELECTION, action: 'offer', domain: 'food', model: 'meal_sharing' };

  const live = changeMode('listings', 'live', chosen, NO_SELECTION);
  assert.deepEqual(live.selection, NO_SELECTION);

  const closed = changeMode('live', null, { ...NO_SELECTION, action: 'search', domain: 'move' }, live.kept);
  assert.deepEqual(closed.selection, NO_SELECTION);

  assert.deepEqual(changeMode(null, 'listings', closed.selection, closed.kept).selection, chosen);
});
