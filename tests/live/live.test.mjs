// The LIVE flow end to end: the real Orchestrator.svelte in several processes against a test relay.
// Tests marked KNOWN RISK pin down what the design accepts on purpose.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, sleep, RIDER_CONTENT, DRIVER_CONTENT } from './harness.mjs';

/** Waits until the relay holds a claim with this `t` prefix (searching is shown before the claim has arrived). */
async function claimOnRelay(relay, prefix) {
  for (let i = 0; i < 100 && claims(relay, prefix).length === 0; i++) await sleep(50);
  return claims(relay, prefix)[0];
}

const claims = (relay, prefix) =>
  [...relay.events.values()].filter((e) => e.kind === 30079 && e.tags.some((t) => t[0] === 't' && t[1].startsWith(prefix)));

test('happy path: rider searches, driver offers and accepts, both end matched', async () => {
  const { relay, peers: [rider, driver], close } = await setup(['rider', 'driver']);
  try {
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');

    driver.submit('offer', DRIVER_CONTENT);
    await driver.waitFor((p) => p.live?.offer, 'driver sees the rider as an offer');
    assert.equal(driver.live.offer.requestId, rider.live.id);

    driver.click('Accept');
    await rider.waitFor((p) => p.live?.status === 'matched', 'rider matched');
    await driver.waitFor((p) => p.live?.status === 'matched', 'driver matched');

    const riderKey = claims(relay, 'need-')[0].pubkey;
    const driverKey = claims(relay, 'offer-')[0].pubkey;
    assert.equal(rider.live.peerPubkey, driverKey);
    assert.equal(driver.live.peerPubkey, riderKey);
    assert.equal(driver.live.offer.requestId, rider.live.id, 'the matched ride stays visible to the driver');
    assert.ok(driver.states.some((st) => st.live?.status === 'confirming'), 'the driver passed through "confirming"');
    assert.ok(rider.states.some((st) => st.live?.status === 'confirming'), 'the rider passed through "confirming"');
    assert.equal(JSON.parse(claims(relay, 'need-')[0].content).winnerOfferId, driver.live.id, 'the claim names the driver\'s offer');
    assert.equal(rider.states.at(-1).inFlight, false);
    assert.equal(driver.states.at(-1).inFlight, false);
    assert.equal(JSON.parse(claims(relay, 'need-')[0].content).status, 'matched');
  } finally { close(); }
});

test('the driver can decline: the offer goes away, the rider is not told', async () => {
  const { peers: [rider, driver], close } = await setup(['rider', 'driver']);
  try {
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');
    driver.submit('offer', DRIVER_CONTENT);
    await driver.waitFor((p) => p.live?.offer, 'offer');

    driver.click('Decline');
    await driver.waitFor((p) => p.live && p.live.offer === null, 'offer gone');
    await sleep(500);
    assert.equal(rider.live.status, 'searching');
    assert.equal(driver.live.status, 'searching');
  } finally { close(); }
});

test('two drivers accept the same rider: the first wins, the other drops back to searching', async () => {
  const { relay, peers: [rider, a, b], close } = await setup(['rider', 'a', 'b']);
  try {
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');
    a.submit('offer', DRIVER_CONTENT);
    b.submit('offer', DRIVER_CONTENT);
    await a.waitFor((p) => p.live?.offer, 'a offer');
    await b.waitFor((p) => p.live?.offer, 'b offer');

    a.click('Accept');
    await rider.waitFor((p) => p.live?.status === 'matched', 'rider matched');
    await a.waitFor((p) => p.live?.status === 'matched', 'a matched');
    await b.waitFor((p) => p.live && p.live.offer === null, 'b dropped the rider');
    assert.equal(b.live.status, 'searching');
    assert.equal(rider.live.peerPubkey, claims(relay, 'offer-').find((e) => e.pubkey === rider.live.peerPubkey)?.pubkey);
  } finally { close(); }
});

test('the rider cancels: the driver drops the request at once (point 11)', async () => {
  const { peers: [rider, driver], close } = await setup(['rider', 'driver']);
  try {
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');
    driver.submit('offer', DRIVER_CONTENT);
    await driver.waitFor((p) => p.live?.offer, 'offer');

    rider.click(null);
    await rider.waitFor((p) => p.live === null, 'rider session gone');
    await driver.waitFor((p) => p.live && p.live.offer === null, 'the driver no longer offers the cancelled request');
    assert.equal(driver.live.status, 'searching');
  } finally { close(); }
});

import { stranger } from './harness.mjs';
import { startRelay } from './relay.mjs';

test('a stranger\'s claim "matched, winner = driver" does not match the driver (point 1)', async () => {
  const { relay, peers: [driver], close } = await setup(['driver']);
  try {
    driver.submit('offer', DRIVER_CONTENT);
    await driver.waitFor((p) => p.live?.status === 'searching', 'driver searching');
    const mine = await claimOnRelay(relay, 'offer-');
    const driverKey = mine.pubkey;
    const cell = mine.tags.find((t) => t[0] === 'g')[1];

    const fake = stranger(relay.port);
    await fake.claim({ d: 'live-requester-fake', t: 'need-ridehailing', g: cell, body: { status: 'matched', winnerPubkey: driverKey, winnerOfferId: mine.tags.find((t) => t[0] === 'd')[1], location: RIDER_CONTENT.location } });

    await sleep(2000);
    assert.equal(driver.live.status, 'searching');
    assert.equal(driver.live.offer, null);
    assert.equal([...relay.events.values()].filter((e) => e.tags.some((t) => t[0] === 'p' && t[1] === fake.pubkey)).length, 0, 'the driver sends nothing back');
  } finally { close(); }
});

test('a stranger\'s accept for another request does not take over the rider\'s', async () => {
  const { relay, peers: [rider], close } = await setup(['rider']);
  try {
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');
    const mine = await claimOnRelay(relay, 'need-');
    const cell = mine.tags.find((t) => t[0] === 'g')[1];

    const fake = stranger(relay.port);
    await fake.claim({ d: 'live-provider-fake', t: 'offer-ridehailing', g: cell, body: { status: 'searching', location: DRIVER_CONTENT.location }, accept: { to: mine.pubkey, requestId: 'live-requester-other' } });

    await sleep(2000);
    assert.equal(rider.live.status, 'searching');
    assert.equal(rider.live.peerPubkey, undefined);
  } finally { close(); }
});

test('an accept from outside the rider\'s area reaches him by the p tag', async () => {
  const { relay, peers: [rider], close } = await setup(['rider']);
  try {
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');
    const mine = await claimOnRelay(relay, 'need-');

    const fake = stranger(relay.port);
    await fake.claim({ d: 'live-provider-fake', t: 'offer-ridehailing', g: 's00000', body: { status: 'searching', location: DRIVER_CONTENT.location }, accept: { to: mine.pubkey, requestId: rider.live.id } });

    await rider.waitFor((p) => p.live?.status === 'confirming', 'rider confirming');
    assert.equal(rider.live.peerPubkey, fake.pubkey);
  } finally { close(); }
});

test('KNOWN RISK: somebody who accepts, confirms and then never shows up is a match for the rider', async () => {
  const { relay, peers: [rider], close } = await setup(['rider']);
  try {
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');
    const mine = await claimOnRelay(relay, 'need-');
    const cell = mine.tags.find((t) => t[0] === 'g')[1];

    const fake = stranger(relay.port);
    await fake.claim({ d: 'live-provider-fake', t: 'offer-ridehailing', g: cell, body: { status: 'searching', location: DRIVER_CONTENT.location }, accept: { to: mine.pubkey, requestId: rider.live.id } });

    // The match stands only when the other side confirmed it with its own claim.
    await rider.waitFor((p) => p.live?.status === 'confirming', 'rider confirming');
    await sleep(1100); // a newer created_at, or the relay keeps the older claim
    await fake.claim({ d: 'live-provider-fake', t: 'offer-ridehailing', g: cell, body: { status: 'matched', categoryIds: ['person'], winnerPubkey: mine.pubkey, winnerRequestId: rider.live.id, location: DRIVER_CONTENT.location } });

    await rider.waitFor((p) => p.live?.status === 'matched', 'rider matched');
    assert.equal(rider.live.peerPubkey, fake.pubkey);
  } finally { close(); }
});

// ─── Step 1: a message counts as delivered when a relay answered OK ───

test('a first claim that no relay confirms is sent again until one does', async () => {
  const { relay, peers: [rider], close } = await setup(['rider']);
  try {
    relay.faults.handle = () => 'silent';
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.unsent, 'the failed claim is shown', 15000);
    assert.equal(rider.live.status, 'searching');
    relay.faults.handle = () => 'ok';
    await rider.waitFor((p) => p.live?.status === 'searching' && !p.live.unsent, 'the claim is out', 20000);
  } finally { close(); }
});

test('one answering relay is enough', async () => {
  const { relay, peers: [rider], close } = await setup(['rider']);
  try {
    // Only one of the seven relay URLs answers.
    relay.faults.handle = (url) => (url.includes('nos.lol') ? 'ok' : 'silent');
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'searching');
    await sleep(6500);
    assert.equal(rider.live.status, 'searching', 'the claim was confirmed, the session goes on');
  } finally { close(); }
});

test('the accept is lost for a while: it is published again, then both match', async () => {
  const { relay, peers: [rider, driver], close } = await setup(['rider', 'driver']);
  try {
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');
    driver.submit('offer', DRIVER_CONTENT);
    await driver.waitFor((p) => p.live?.offer, 'offer');

    const until = Date.now() + 3500;
    relay.faults.handle = (_url, e) => (isAcceptClaim(e) && Date.now() < until ? 'drop' : 'ok');
    driver.click('Accept');
    await driver.waitFor((p) => p.live?.status === 'confirming', 'driver confirming');
    assert.equal(rider.live.status, 'searching');

    await rider.waitFor((p) => p.live?.status === 'matched', 'rider matched after the retry', 12000);
    await driver.waitFor((p) => p.live?.status === 'matched', 'driver matched');
  } finally { close(); }
});

// ─── Step 3: disturbances of the handshake ───

const isMatchedClaim = (e) => e.kind === 30079 && e.content.includes('"status":"matched"');
const isAcceptClaim = (e) => e.kind === 30079 && e.tags.some((t) => t[0] === 'p');

test('`matched` is lost for a while: the rider shows "confirming" until relays confirmed it, then both match', async () => {
  const { relay, peers: [rider, driver], close } = await setup(['rider', 'driver']);
  try {
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');
    driver.submit('offer', DRIVER_CONTENT);
    await driver.waitFor((p) => p.live?.offer, 'offer');

    const until = Date.now() + 3500;
    relay.faults.handle = (_url, e) => (isMatchedClaim(e) && Date.now() < until ? 'drop' : 'ok');
    driver.click('Accept');

    await rider.waitFor((p) => p.live?.status === 'confirming', 'rider confirming');
    assert.equal(driver.live.status, 'confirming');
    await rider.waitFor((p) => p.live?.status === 'matched', 'rider matched after the retry', 12000);
    await driver.waitFor((p) => p.live?.status === 'matched', 'driver matched');
  } finally { close(); }
});

test('`matched` never comes through: both search again after the window; the driver does not get this rider again', async () => {
  const { relay, peers: [rider, driver], close } = await setup(['rider', 'driver']);
  try {
    rider.timings({ handshakeSecs: 5 });
    driver.timings({ handshakeSecs: 5 });
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');
    driver.submit('offer', DRIVER_CONTENT);
    await driver.waitFor((p) => p.live?.offer, 'offer');

    relay.faults.handle = (_url, e) => (isMatchedClaim(e) ? 'drop' : 'ok');
    driver.click('Accept');

    await driver.waitFor((p) => p.live?.status === 'searching' && p.live?.notice === 'not_selected', 'driver searching again', 9000);
    await rider.waitFor((p) => p.live?.status === 'searching' && p.live?.notice === 'handshake_failed', 'rider searching again', 9000);
    relay.faults.handle = () => 'ok';
    await sleep(2000);
    assert.equal(driver.live.offer, null);
    const ids = new Set(claims(relay, 'need-').map((e) => e.tags.find((t) => t[0] === 'd')[1]));
    assert.ok(ids.has(`${rider.live.id}.1`), 'the rider searches under a new claim id');
  } finally { close(); }
});

test('the driver\'s confirmation is lost: the rider gives up after the silence and the matched driver searches again', async () => {
  const { relay, peers: [rider, driver], close } = await setup(['rider', 'driver']);
  try {
    rider.timings({ silenceSecs: 6 });
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');
    driver.submit('offer', DRIVER_CONTENT);
    await driver.waitFor((p) => p.live?.offer, 'offer');
    const driverKey = (await claimOnRelay(relay, 'offer-')).pubkey;

    relay.faults.handle = (_url, e) => (isMatchedClaim(e) && e.pubkey === driverKey ? 'drop' : 'ok');
    driver.click('Accept');

    await driver.waitFor((p) => p.live?.status === 'matched', 'driver matched');
    await rider.waitFor((p) => p.live?.status === 'searching' && p.live?.notice === 'handshake_failed', 'rider searching again', 12000);
    await driver.waitFor((p) => p.live?.status === 'searching' && p.live?.notice === 'handshake_failed', 'driver searching again', 12000);
    // Neither side takes the other again in this search.
    relay.faults.handle = () => 'ok';
    await sleep(2000);
    assert.ok(claims(relay, 'need-').some((e) => e.tags.find((t) => t[0] === 'd')[1] === `${rider.live.id}.1`), 'the rider searches on');
    assert.equal(driver.live.offer, null);
    // A new search of the rider is offered, and that one goes through.
    const before = rider.live.id;
    rider.click('Cancel Request');
    await rider.waitFor((p) => !p.live, 'the old search closed');
    rider.submit('search', RIDER_CONTENT);
    await driver.waitFor((p) => p.live?.offer && !p.live.offer.requestId.startsWith(before), 'the new search', 25000);
    driver.click('Accept');
    await rider.waitFor((p) => p.live?.status === 'matched', 'rider matched', 12000);
    await driver.waitFor((p) => p.live?.status === 'matched', 'driver matched', 12000);
  } finally { close(); }
});

test('the driver cancels while the rider is confirming: the rider searches on', async () => {
  const { relay, peers: [rider, driver], close } = await setup(['rider', 'driver']);
  try {
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');
    driver.submit('offer', DRIVER_CONTENT);
    await driver.waitFor((p) => p.live?.offer, 'offer');

    const riderKey = (await claimOnRelay(relay, 'need-')).pubkey;
    relay.faults.handle = (_url, e) => (isMatchedClaim(e) && e.pubkey === riderKey ? 'drop' : 'ok');
    driver.click('Accept');
    await rider.waitFor((p) => p.live?.status === 'confirming', 'rider confirming');

    driver.click('Stop Offering');
    await driver.waitFor((p) => p.live === null, 'driver session gone');
    await rider.waitFor((p) => p.live?.status === 'searching' && p.live?.notice === 'driver_withdrew', 'rider searching again', 9000);
  } finally { close(); }
});

test('the rider cancels while confirming: the driver is released and drops the request', async () => {
  const { relay, peers: [rider, driver], close } = await setup(['rider', 'driver']);
  try {
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');
    driver.submit('offer', DRIVER_CONTENT);
    await driver.waitFor((p) => p.live?.offer, 'offer');

    relay.faults.handle = (_url, e) => (isMatchedClaim(e) ? 'drop' : 'ok');
    driver.click('Accept');
    await rider.waitFor((p) => p.live?.status === 'confirming', 'rider confirming');

    rider.click(null);
    await rider.waitFor((p) => p.live === null, 'rider session gone');
    await driver.waitFor((p) => p.live && p.live.offer === null && p.live.status === 'searching', 'driver released and request dropped', 9000);
  } finally { close(); }
});

// ─── Step 4: a reload ends nothing ───

test('reload while searching: the session is back, goes on searching and still gets matched', async () => {
  const { relay, peers: [rider, driver], close } = await setup(['rider', 'driver']);
  try {
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');
    await rider.reload();
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching again after the reload');

    driver.submit('offer', DRIVER_CONTENT);
    await driver.waitFor((p) => p.live?.offer, 'offer');
    driver.click('Accept');
    await rider.waitFor((p) => p.live?.status === 'matched', 'rider matched');
    await driver.waitFor((p) => p.live?.status === 'matched', 'driver matched');
  } finally { close(); }
});

test('reload while the rider is confirming: the attempt goes on and the match stands', async () => {
  const { relay, peers: [rider, driver], close } = await setup(['rider', 'driver']);
  try {
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');
    driver.submit('offer', DRIVER_CONTENT);
    await driver.waitFor((p) => p.live?.offer, 'offer');

    relay.faults.handle = (_url, e) => (isMatchedClaim(e) ? 'drop' : 'ok');
    driver.click('Accept');
    await rider.waitFor((p) => p.live?.status === 'confirming', 'rider confirming');

    relay.faults.handle = () => 'ok';
    await rider.reload();
    await rider.waitFor((p) => p.live?.status === 'matched', 'rider matched after the reload', 12000);
    await driver.waitFor((p) => p.live?.status === 'matched', 'driver matched');
  } finally { close(); }
});

test('reload after the match: both are still matched, nothing ended', async () => {
  const { relay, peers: [rider, driver], close } = await setup(['rider', 'driver']);
  try {
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');
    driver.submit('offer', DRIVER_CONTENT);
    await driver.waitFor((p) => p.live?.offer, 'offer');
    driver.click('Accept');
    await rider.waitFor((p) => p.live?.status === 'matched', 'rider matched');
    await driver.waitFor((p) => p.live?.status === 'matched', 'driver matched');

    await rider.reload();
    await driver.reload();
    await sleep(2500);
    assert.equal(rider.live?.status, 'matched');
    assert.equal(driver.live?.status, 'matched');
    assert.equal(rider.live.peerPubkey, driver.live.ownPubkey ?? rider.live.peerPubkey);
  } finally { close(); }
});

test('from the tap to "Close" there is no pill: no Abort button, everything is in the LiveView', async () => {
  const { peers: [rider], close } = await setup(['rider']);
  try {
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');
    const screen = await rider.screen();
    assert.equal(screen.pill, null);
    assert.match(screen.view, /Waiting for Driver.*Looking for a driver nearby…/);
    assert.equal(rider.starting, null);
    rider.click('Cancel Request');
    await rider.waitFor((p) => p.live === null, 'rider closed');
    await sleep(600);
    assert.match((await rider.screen()).pill ?? 'relay', /relay/);
  } finally { close(); }
});

test('the session is not ended by a reload even when nobody comes: the rider still searches after it', async () => {
  const { peers: [rider], close } = await setup(['rider']);
  try {
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');
    await rider.reload();
    await sleep(1500);
    assert.equal(rider.live?.status, 'searching');
    assert.equal(rider.states.at(-1).inFlight, false);
  } finally { close(); }
});

// ─── Step 5: ending a ride ───

async function matchedPeers(count = ['rider', 'driver']) {
  const env = await setup(count);
  const [rider, driver] = env.peers;
  rider.submit('search', RIDER_CONTENT);
  await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');
  driver.submit('offer', DRIVER_CONTENT);
  await driver.waitFor((p) => p.live?.offer, 'offer');
  driver.click('Accept');
  await rider.waitFor((p) => p.live?.status === 'matched', 'rider matched');
  await driver.waitFor((p) => p.live?.status === 'matched', 'driver matched');
  return env;
}

test('the rider cancels the ride: asked first, then both end on a frozen screen; the driver can offer again', async () => {
  const { peers: [rider, driver], close } = await matchedPeers();
  try {
    driver.position(10.32, 123.89);
    rider.click('Cancel');
    await sleep(300);
    rider.click('Back');
    await sleep(300);
    assert.equal(rider.live.status, 'matched', '"Back" changes nothing');
    assert.equal(driver.live.status, 'matched');

    rider.click('Cancel');
    await sleep(300);
    rider.click('Sure');
    await rider.waitFor((p) => p.live?.status === 'ended' && p.live?.endReason === 'self_aborted', 'rider ended');
    await driver.waitFor((p) => p.live?.status === 'ended' && p.live?.endReason === 'partner_aborted', 'driver told');

    const before = driver.live.id;
    driver.click('Offer Again');
    await driver.waitFor((p) => p.live?.status === 'searching' && p.live?.id !== before, 'driver offers again with a new session');

    rider.click('Close');
    await rider.waitFor((p) => p.live === null, 'rider closed');
  } finally { close(); }
});

test('a driver blocks the rider of a cancelled ride: asked first, and a new search of his is not offered', async () => {
  const { peers: [rider, driver], close } = await matchedPeers();
  try {
    rider.click('Cancel');
    await sleep(300);
    rider.click('Sure');
    await driver.waitFor((p) => p.live?.endReason === 'partner_aborted', 'driver told');
    await rider.waitFor((p) => p.live?.status === 'ended', 'rider ended');

    driver.click('Block');
    await sleep(300);
    driver.click('Sure');
    await driver.waitFor((p) => p.live?.partnerBlocked === true, 'blocked');

    driver.click('Offer Again');
    await driver.waitFor((p) => p.live?.status === 'searching', 'driver offers again');
    rider.click('Close');
    await rider.waitFor((p) => p.live === null, 'rider closed');
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching again');
    await sleep(3000);
    assert.equal(driver.live.offer, null);
  } finally { close(); }
});

test('the rider confirms the plate: the ride ends on both sides; the driver keeps it across a reload until "Close"', async () => {
  const { peers: [rider, driver], close } = await matchedPeers();
  try {
    await rider.waitFor((p) => p.live?.share?.partnerVehicle, 'the plate is there');
    rider.click('Check Vehicle');
    await sleep(300);
    rider.click('Sure');
    await rider.waitFor((p) => p.live?.endReason === 'self_done', 'rider done');
    await driver.waitFor((p) => p.live?.endReason === 'partner_done', 'driver told');
    await sleep(500);
    await driver.reload();
    await driver.waitFor((p) => p.live?.endReason === 'partner_done', 'still there after the reload', 5000);
    driver.click('Close');
    await driver.waitFor((p) => p.live === null, 'closed');
    await sleep(500);
    await driver.reload();
    await sleep(1500);
    assert.equal(driver.live, null, 'a closed ride does not come back');
  } finally { close(); }
});

test('a cancel that cannot be delivered ends here at once, survives a reload and arrives later', async () => {
  const { relay, peers: [rider, driver], close } = await matchedPeers();
  try {
    relay.faults.handle = (_url, e) => (e.kind === 30081 ? 'drop' : 'ok');
    rider.click('Cancel');
    await sleep(300);
    rider.click('Sure');
    await rider.waitFor((p) => p.live?.status === 'ended', 'ended');
    assert.equal(driver.live.status, 'matched');

    // The frozen picture is gone after a reload; the order to tell the driver is not.
    await rider.reload();
    await sleep(1000);
    assert.equal(rider.live, null);
    relay.faults.handle = () => 'ok';
    await driver.waitFor((p) => p.live?.endReason === 'partner_aborted', 'driver told', 40000);
  } finally { close(); }
});

test('somebody who pays differently is not seen', async () => {
  const { peers: [rider, driver], close } = await setup(['rider', 'driver']);
  try {
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');
    driver.send({ cmd: 'submit', action: 'offer', payload: { tags: [['domain', 'move'], ['model', 'ridehailing'], ['anypay', 'swap']], content: JSON.stringify(DRIVER_CONTENT) } });
    await driver.waitFor((p) => p.live?.status === 'searching', 'driver searching');
    await sleep(2500);
    assert.equal(driver.live.offer, null);
  } finally { close(); }
});

test('a driver of another vehicle is not seen; "both" sees every driver', async () => {
  const { peers: [rider, driver, driver2], close } = await setup(['rider', 'driver', 'driver']);
  try {
    rider.submit('search', { ...RIDER_CONTENT, vehicleIds: ['motorbike'] });
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');
    driver.submit('offer', { ...DRIVER_CONTENT, vehicleIds: ['car'] });
    await driver.waitFor((p) => p.live?.status === 'searching', 'driver searching');
    await sleep(2500);
    assert.equal(driver.live.offer, null, 'the car driver does not see the motorbike request');
    driver2.submit('offer', { ...DRIVER_CONTENT, vehicleIds: ['motorbike'] });
    await driver2.waitFor((p) => p.live?.offer, 'the motorbike driver sees it');
  } finally { close(); }
});

// ─── Step 6: positions and quick replies ───

test('after the match both see the other\'s position, with a time', async () => {
  const { relay, peers: [rider, driver], close } = await setup(['rider', 'driver']);
  try {
    rider.position(10.3157, 123.8854);
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');
    driver.submit('offer', DRIVER_CONTENT);
    await driver.waitFor((p) => p.live?.offer, 'offer');
    // The driver has driven on since he made the offer.
    driver.position(10.32, 123.89);
    driver.click('Accept');

    await rider.waitFor((p) => p.live?.share?.partner, 'the rider sees the driver');
    await driver.waitFor((p) => p.live?.share?.partner, 'the driver sees the rider');
    assert.deepEqual([rider.live.share.partner.lat, rider.live.share.partner.lon], [10.32, 123.89]);
    assert.deepEqual([driver.live.share.partner.lat, driver.live.share.partner.lon], [10.3157, 123.8854]);

    // Only the content is encrypted; relays hold one replaceable event per sender and match.
    const events = [...relay.events.values()].filter((e) => e.kind === 30081);
    assert.equal(events.length, 2);
    assert.ok(events.every((e) => !e.content.includes('10.3')), 'the position is not readable on the relay');
  } finally { close(); }
});

test('a quick reply: sent, seen by the other side, and acknowledged', async () => {
  const { peers: [rider, driver], close } = await matchedPeers();
  try {
    await rider.waitFor((p) => p.live?.share, 'share');
    rider.click('Waiting here');
    await driver.waitFor((p) => p.live?.share?.partnerPill?.id === 'waiting_here', 'the driver sees the reply', 8000);
    await rider.waitFor((p) => p.live?.share?.pill?.status === 'arrived', 'the rider sees "delivered"', 8000);

    driver.click('On my way');
    await rider.waitFor((p) => p.live?.share?.partnerPill?.id === 'on_my_way', 'the rider sees the driver\'s reply', 8000);
  } finally { close(); }
});

test('a reload during the match keeps the other side\'s last position', async () => {
  const { peers: [rider, driver], close } = await setup(['rider', 'driver']);
  try {
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');
    driver.submit('offer', DRIVER_CONTENT);
    await driver.waitFor((p) => p.live?.offer, 'offer');
    // The driver has driven on since he made the offer.
    driver.position(10.32, 123.89);
    driver.click('Accept');
    await rider.waitFor((p) => p.live?.share?.partner, 'the rider sees the driver');

    await rider.reload();
    await rider.waitFor((p) => p.live?.status === 'matched' && p.live?.share?.partner?.lat === 10.32, 'the position is still there');
  } finally { close(); }
});

// ─── Step 7: a live ride has the phone to itself ───

const openSubs = (relay, id) => [...relay.subs].filter((s) => s.id === id).length;

test('while a live ride runs the mission subscriptions are closed; when it is over they come back', async () => {
  const { relay, peers: [rider], close } = await setup(['rider']);
  try {
    await sleepUntil(() => openSubs(relay, 'missions-live') > 0, 'the mission subscription is up');
    assert.ok(openSubs(relay, 'tombstones-mission') > 0);

    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');
    await sleepUntil(() => openSubs(relay, 'missions-live') === 0 && openSubs(relay, 'tombstones-mission') === 0, 'both closed during the ride');

    rider.click(null);
    await rider.waitFor((p) => p.live === null, 'ride cancelled');
    await sleepUntil(() => openSubs(relay, 'missions-live') > 0 && openSubs(relay, 'tombstones-mission') > 0, 'both back after the ride');
  } finally { close(); }
});

test('a reload during a ride: the subscriptions of the missions stay closed until it is over', async () => {
  const { relay, peers: [rider], close } = await setup(['rider']);
  try {
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');
    await rider.reload();
    await rider.waitFor((p) => p.live?.status === 'searching', 'searching again');
    await sleep(2500);
    assert.equal(openSubs(relay, 'missions-live'), 0);
    assert.equal(openSubs(relay, 'tombstones-mission'), 0);
    assert.ok([...relay.subs].some((s) => String(s.id).startsWith('live-disc-')), 'the ride\'s own subscriptions are up');

    rider.click(null);
    await sleepUntil(() => openSubs(relay, 'missions-live') > 0, 'back after the ride');
  } finally { close(); }
});

test('a ride that begins while the mission catch-up page is on its way: the page is taken in, nothing is lost', async () => {
  // The publisher's clock is two hours behind: its mission is older than the live subscription reaches back, so only the catch-up can bring it.
  const { relay, peers: [publisher], addPeer, close } = await setup(['publisher'], { publisher: 7200 });
  try {
    publisher.publishMission('Beach cleanup');
    await sleepUntil(() => [...relay.events.values()].some((e) => e.kind === 30080), 'the mission is on the relay');

    // the rider joins; its catch-up request is held back by the relay
    let release;
    relay.hold.promise = new Promise((r) => (release = r));
    const rider = await addPeer('rider');
    await sleepUntil(() => relay.hold.held > 0, 'the catch-up request is on hold');

    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'the ride has begun');
    assert.equal(rider.states.at(-1).missions, 0);

    // the page arrives while the ride runs: it is processed, not thrown away
    relay.hold.promise = null;
    release();
    await rider.waitFor((p) => p.states.at(-1).missions === 1, 'the mission of the page that was on its way');
    assert.equal(rider.live.status, 'searching');
  } finally { close(); }
});

test('a mission published during a ride is not taken in then; once the ride is over the catch-up brings it', async () => {
  const { relay, peers: [rider], addPeer, close } = await setup(['rider']);
  try {
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'the ride has begun');
    await sleepUntil(() => openSubs(relay, 'missions-live') === 0, 'the mission subscriptions are closed');

    const publisher = await addPeer('publisher');
    publisher.publishMission('Published during the ride');
    await sleepUntil(() => [...relay.events.values()].some((e) => e.kind === 30080), 'the mission is on the relay');
    await sleep(1500);
    assert.equal(rider.states.at(-1).missions, 0, 'nothing came in during the ride');

    rider.click(null);
    await rider.waitFor((p) => p.live === null, 'the ride ended');
    await rider.waitFor((p) => p.states.at(-1).missions === 1, 'the catch-up after the ride');
  } finally { close(); }
});

async function sleepUntil(check, what, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await sleep(100);
  }
  throw new Error('timed out waiting for ' + what);
}

test('after a cancel, the old pickup is refused from further than 50 m; a pickup confirmed again starts the search', async () => {
  const { peers: [rider], close } = await setup(['rider']);
  try {
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');
    assert.deepEqual(rider.live.content.location.from, RIDER_CONTENT.location.from);
    rider.click(null);
    await rider.waitFor((p) => p.live === null, 'rider session gone');

    // About 80 m further on.
    rider.position(10.3161, 123.886);
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.starting?.busy === false, 'refused');
    assert.equal(rider.starting.text, 'Pickup must be within 50 m of you.');
    assert.equal(rider.live, null);

    // As on the screen: "Search Again", then the route dialog with the pickup confirmed again.
    rider.click('Search Again');
    await rider.waitFor((p) => p.starting === null, 'the message is gone');
    const from = { latitude: 10.3161, longitude: 123.886 };
    rider.submit('search', { ...RIDER_CONTENT, location: { ...RIDER_CONTENT.location, from } });
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching again');
    assert.deepEqual(rider.live.content.location.from, from);
    assert.deepEqual(rider.live.content.location.to, RIDER_CONTENT.location.to);
  } finally { close(); }
});

// ─── without a validated time a tap still takes effect ─────────────────

async function matchedPair() {
  const env = await setup(['rider', 'driver']);
  const [rider, driver] = env.peers;
  rider.submit('search', RIDER_CONTENT);
  await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');
  driver.submit('offer', DRIVER_CONTENT);
  await driver.waitFor((p) => p.live?.offer, 'offer');
  driver.click('Accept');
  await rider.waitFor((p) => p.live?.status === 'matched', 'rider matched');
  await driver.waitFor((p) => p.live?.status === 'matched', 'driver matched');
  return { ...env, rider, driver };
}

/** A button that asks first. */
async function sure(peer, label) {
  peer.click(label);
  await sleep(200);
  peer.click('Sure');
}

test('no time: Cancel Request and Stop Offering close at once', async () => {
  const { peers: [rider, driver], close } = await setup(['rider', 'driver']);
  try {
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');
    driver.submit('offer', DRIVER_CONTENT);
    await driver.waitFor((p) => p.live?.offer, 'offer');
    rider.time(true);
    driver.time(true);
    await sleep(300);
    rider.click('Cancel Request');
    driver.click('Decline');
    await rider.waitFor((p) => p.live === null, 'rider closed', 2000);
    await driver.waitFor((p) => p.live && p.live.offer === null, 'request declined', 2000);
    driver.click('Stop Offering');
    await driver.waitFor((p) => p.live === null, 'driver closed', 2000);
    assert.equal(driver.states.at(-1).lastError, null);
  } finally { close(); }
});

for (const [label, endReason] of [['Cancel', 'partner_aborted'], ['Check Vehicle', 'partner_done']]) {
  test(`no time: "${label}" ends the ride here at once; the rider hears it when the time is back`, async () => {
    const { rider, driver, close } = await matchedPair();
    try {
      // Only the rider can confirm the plate.
      const [by, other] = label === 'Cancel' ? [driver, rider] : [rider, driver];
      await rider.waitFor((p) => p.live?.share?.partnerVehicle, 'the plate is there');
      by.time(true);
      await sleep(300);
      await sure(by, label);
      await by.waitFor((p) => p.live?.status === 'ended', 'ended', 2000);
      await sleep(1500);
      assert.equal(other.live.status, 'matched');
      by.time(false);
      await other.waitFor((p) => p.live?.endReason === endReason, 'the other side hears it', 20000);
    } finally { close(); }
  });
}

test('restart without time: the matched ride is there at once and can be ended; the message goes out later', async () => {
  const { rider, driver, close } = await matchedPair();
  try {
    driver.time(true);
    await sleep(300);
    await driver.reload();
    await driver.waitFor((p) => p.live?.status === 'matched', 'shown again without time', 3000);
    await sure(driver, 'Cancel');
    await driver.waitFor((p) => p.live?.status === 'ended', 'ended', 2000);
    await driver.reload();
    await sleep(500);
    driver.time(false);
    await rider.waitFor((p) => p.live?.endReason === 'partner_aborted', 'rider hears it', 20000);
    await sleep(2500);
    assert.equal(driver.live, null, 'the ride that was ended does not come back');
  } finally { close(); }
});

test('no time: Block is shown at once and holds once the time is back', async () => {
  const { relay, rider, driver, close } = await matchedPair();
  try {
    await sure(rider, 'Cancel');
    await driver.waitFor((p) => p.live?.status === 'ended', 'driver sees the cancel');
    driver.time(true);
    await sleep(300);
    await sure(driver, 'Block');
    await driver.waitFor((p) => p.live?.partnerBlocked, 'shown as blocked', 2000);
    driver.time(false);
    await sleep(500);
    driver.click('Offer Again');
    await driver.waitFor((p) => p.live?.status === 'searching', 'offering again', 20000);
    rider.click('Close');
    await rider.waitFor((p) => p.live === null, 'rider closed');
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching again');
    await claimOnRelay(relay, 'need-');
    await sleep(2000);
    assert.equal(driver.live.offer, null, 'the blocked rider is not offered');
  } finally { close(); }
});

test('no time: an accept waits and goes out when the time is back', async () => {
  const { peers: [rider, driver], close } = await setup(['rider', 'driver']);
  try {
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');
    driver.submit('offer', DRIVER_CONTENT);
    await driver.waitFor((p) => p.live?.offer, 'offer');
    driver.time(true);
    await sleep(300);
    driver.click('Accept');
    await driver.waitFor((p) => p.live?.status === 'confirming', 'waiting', 2000);
    await sleep(2500);
    assert.equal(rider.live.status, 'searching');
    driver.time(false);
    await rider.waitFor((p) => p.live?.status === 'matched', 'rider matched', 12000);
    await driver.waitFor((p) => p.live?.status === 'matched', 'driver matched', 5000);
  } finally { close(); }
});

test('restart with an accept that still waits: it goes on waiting and goes out when the time is back', async () => {
  const { peers: [rider, driver], close } = await setup(['rider', 'driver']);
  try {
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');
    driver.submit('offer', DRIVER_CONTENT);
    await driver.waitFor((p) => p.live?.offer, 'offer');
    driver.time(true);
    await sleep(300);
    driver.click('Accept');
    await driver.waitFor((p) => p.live?.status === 'confirming', 'waiting', 2000);
    await driver.reload();
    driver.time(false);
    await rider.waitFor((p) => p.live?.status === 'matched', 'rider matched', 20000);
    await driver.waitFor((p) => p.live?.status === 'matched', 'driver matched', 5000);
  } finally { close(); }
});

test('no time: a quick reply is shown as going out and arrives when the time is back', async () => {
  const { rider, driver, close } = await matchedPair();
  try {
    driver.time(true);
    await sleep(300);
    driver.click('On my way');
    await driver.waitFor((p) => p.live?.share?.pill?.status === 'sending', 'going out', 2000);
    await sleep(1500);
    assert.equal(rider.live.share.partnerPill, null);
    driver.time(false);
    await rider.waitFor((p) => p.live?.share?.partnerPill?.id === 'on_my_way', 'rider got it', 8000);
    await driver.waitFor((p) => p.live?.share?.pill?.status === 'arrived', 'arrived', 20000);
  } finally { close(); }
});

test('"Offer Again" that cannot start says why in the ended screen; the next tap starts', async () => {
  const { rider, driver, close } = await matchedPair();
  try {
    await sure(driver, 'Cancel');
    await rider.waitFor((p) => p.live?.status === 'ended', 'rider sees the cancel');
    driver.time(true);
    await sleep(300);
    driver.click('Offer Again');
    await driver.waitFor((p) => p.starting?.busy === false, 'time message', 3000);
    assert.match(driver.starting.text, /time could not be checked/);
    assert.equal(driver.live.status, 'ended');
    const screen = await driver.screen();
    assert.equal(screen.pill, null);
    assert.match(screen.view, /Ride cancelled.*time could not be checked.*Block.*Offer Again.*Close/);
    driver.time(false);
    await sleep(1500);
    assert.equal(driver.live.status, 'ended', 'nothing starts by itself');
    driver.click('Offer Again');
    await driver.waitFor((p) => p.live?.status === 'searching', 'offering again', 8000);
    assert.equal(driver.starting, null);
  } finally { close(); }
});

test('a new ride without a relay: "Connecting…" for 5 s, then the reason, all in the LiveView', async () => {
  const { relay, peers: [rider], close } = await setup(['rider']);
  let back;
  try {
    relay.unreachable();
    await sleep(800);
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.starting?.busy, 'connecting', 2000);
    let screen = await rider.screen();
    assert.equal(screen.pill, null);
    assert.match(screen.view, /Waiting for Driver.*Connecting….*Cancel Request/);
    await sleep(3000);
    assert.equal(rider.starting.busy, true, 'still waiting after 3 s');
    await rider.waitFor((p) => p.starting?.busy === false, 'no relay message', 4000);
    screen = await rider.screen();
    assert.equal(screen.pill, null);
    assert.match(screen.view, /Waiting for Driver.*reach any relay.*Search Again.*Close/);
    assert.equal(rider.live, null);

    back = await startRelay(relay.port);
    await sleep(500);
    assert.equal(rider.live, null, 'nothing starts by itself');
    // "Search Again" opens the route dialog; the search starts when the rider submits it.
    rider.click('Search Again');
    await sleep(500);
    assert.equal(rider.starting, null, 'the message is gone');
    assert.equal(rider.live, null);
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching', 8000);
  } finally { close(); back?.close(); }
});

test('"Cancel Request" while connecting, and "Close" after the message: nothing starts, the menu is free', async () => {
  const { relay, peers: [rider], close } = await setup(['rider']);
  let back;
  try {
    relay.unreachable();
    await sleep(800);
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.starting?.busy, 'connecting', 2000);
    rider.click('Cancel Request');
    await rider.waitFor((p) => p.starting === null && p.states.at(-1).submitting === false, 'screen closed', 1000);

    // The next tap, while the first wait still runs out, is a wait of its own.
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.starting?.busy, 'connecting again', 2000);
    await rider.waitFor((p) => p.starting?.busy === false, 'no relay message', 8000);
    rider.click('Close');
    await rider.waitFor((p) => p.starting === null, 'screen closed', 1000);

    back = await startRelay(relay.port);
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.starting?.busy || p.live, 'on its way', 2000);
    rider.click('Cancel Request');
    await sleep(6000);
    assert.equal(rider.live, null);
    assert.equal(rider.starting, null);
  } finally { close(); back?.close(); }
});

test('a tap that finds no relay reconnects at once and goes on: no second tap', async () => {
  const { relay, peers: [rider], close } = await setup(['rider']);
  let back;
  try {
    relay.unreachable();
    // Long enough for the next attempt of the app's own to be several seconds away.
    await sleep(8000);
    back = await startRelay(relay.port);
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching', 2500);
    assert.equal(rider.starting, null);
  } finally { close(); back?.close(); }
});

test('all relays lost during a ride: "Connection lost. Trying again…" in the LiveView, no pill', async () => {
  const { relay, peers: [rider], close } = await setup(['rider']);
  try {
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');
    relay.unreachable();
    // The card says so only after 5 s without any relay.
    await sleep(6000);
    const screen = await rider.screen();
    assert.equal(screen.pill, null);
    assert.match(screen.view, /Waiting for Driver.*Connection lost. Trying again…/);
  } finally { close(); }
});

test('"Offer Again" while connecting: the ended screen stays; "Block" works and "Close" calls the new ride off', async () => {
  const { relay, rider, driver, close } = await matchedPair();
  let back;
  try {
    await sure(rider, 'Cancel');
    await driver.waitFor((p) => p.live?.status === 'ended', 'driver sees the cancel');
    relay.unreachable();
    await sleep(800);
    driver.click('Offer Again');
    await driver.waitFor((p) => p.starting?.busy, 'connecting', 2000);
    const screen = await driver.screen();
    assert.equal(screen.pill, null);
    assert.match(screen.view, /Ride cancelled.*Connecting….*Block.*Offer Again.*Close/);
    await sure(driver, 'Block');
    await driver.waitFor((p) => p.live?.partnerBlocked, 'blocked', 2000);
    assert.equal(driver.starting.busy, true);
    driver.click('Close');
    await driver.waitFor((p) => p.live === null && p.starting === null, 'closed', 2000);
    back = await startRelay(relay.port);
    await sleep(6000);
    assert.equal(driver.live, null);
  } finally { close(); back?.close(); }
});

test('"Block" tapped while "Offer Again" is connecting: the new ride still starts', async () => {
  const { relay, rider, driver, close } = await matchedPair();
  let back;
  try {
    await sure(rider, 'Cancel');
    await driver.waitFor((p) => p.live?.status === 'ended', 'driver sees the cancel');
    relay.unreachable();
    await sleep(800);
    driver.click('Offer Again');
    await sure(driver, 'Block');
    await driver.waitFor((p) => p.live?.partnerBlocked, 'blocked', 2000);
    assert.equal(driver.starting.busy, true);
    // Back within the wait: the app's own next attempt finds it.
    back = await startRelay(relay.port);
    await driver.waitFor((p) => p.live?.status === 'searching', 'offering again', 8000);
    assert.equal(driver.starting, null);
  } finally { close(); back?.close(); }
});

test('an accept that cannot go out is given up after the wait; the rider is offered again', async () => {
  const { peers: [rider, driver], close } = await setup(['rider', 'driver']);
  try {
    driver.timings({ acceptWaitSecs: 3 });
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');
    driver.submit('offer', DRIVER_CONTENT);
    await driver.waitFor((p) => p.live?.offer, 'offer');
    driver.time(true);
    await sleep(300);
    driver.click('Accept');
    await driver.waitFor((p) => p.live?.status === 'searching' && p.live.notice === 'request_unavailable', 'given up', 8000);
    driver.time(false);
    await driver.waitFor((p) => p.live?.offer, 'offered again', 40000);
    assert.equal(rider.live.status, 'searching');
  } finally { close(); }
});

// ─── publishing and deleting listings and missions ───

const state = (p) => p.states.at(-1);
const missionsOnRelay = (relay) => [...relay.events.values()].filter((e) => e.kind === 30080);
const isDeleted = (e) => e.tags.some((t) => t[0] === 't' && t[1] === 'DELETE');
const offerListing = (peer) =>
  peer.send({
    cmd: 'submit',
    action: 'offer',
    payload: {
      tags: [['domain', 'goods'], ['model', 'goods_sharing'], ['anypay', 'share']],
      content: JSON.stringify({ title: 'Ladder', categoryId: 'tools-equipment', interactionMode: 'in_person', location: { geometry: 'point', point: { latitude: 10.3158, longitude: 123.8855 } } }),
    },
  });

test('a mission that no relay confirms is not published; a second try does not add a second one', async () => {
  const { relay, peers: [me], close } = await setup(['me']);
  try {
    // The worst case: the relay took it, only its answer is lost.
    relay.faults.handle = () => 'silent';
    me.publishMission('Beach cleanup');
    await me.waitFor((p) => state(p)?.lastError === 'Failed to publish mission — no relay confirmed it.', 'the failure', 12000);
    assert.equal(state(me).inFlight, false);

    await sleep(1100); // a newer created_at, or the relay keeps the older one
    relay.faults.handle = (url) => (url.includes('nos.lol') ? 'ok' : 'silent');
    me.publishMission('Beach cleanup');
    await me.waitFor((p) => state(p).missions === 1 && !state(p).inFlight, 'published', 12000);
    assert.equal(missionsOnRelay(relay).length, 1);
  } finally { close(); }
});

test('publishing cannot be aborted', async () => {
  const { relay, peers: [me], close } = await setup(['me']);
  try {
    relay.faults.handle = () => 'silent';
    me.publishMission('Beach cleanup');
    await me.waitFor((p) => state(p)?.inFlight, 'publishing');
    const screen = await me.screen();
    assert.match(screen.pill, /Synchronizing/);
    assert.doesNotMatch(screen.pill, /Abort/);
  } finally { close(); }
});

test('a listing is published once a relay confirmed it; without one the person is told', async () => {
  const { relay, peers: [me], close } = await setup(['me']);
  try {
    relay.faults.handle = () => 'silent';
    offerListing(me);
    await me.waitFor((p) => state(p)?.lastError === 'Failed to publish — no relay confirmed it.', 'the failure', 12000);
    assert.equal(state(me).listingIds.length, 0);
  } finally { close(); }

  const second = await setup(['me']);
  try {
    second.relay.faults.handle = (url) => (url.includes('nos.lol') ? 'ok' : 'silent');
    const [me] = second.peers;
    offerListing(me);
    await me.waitFor((p) => state(p)?.listingIds.length === 1 && !state(p).inFlight, 'published', 12000);

    // Delete takes the same way as for a mission.
    second.relay.faults.handle = () => 'ok';
    await sleep(1100);
    me.send({ cmd: 'delete', kind: 'listing', id: state(me).listingIds[0] });
    await me.waitFor((p) => state(p).listingIds.length === 0, 'gone here', 3000);
    await sleepUntil(() => [...second.relay.events.values()].filter((e) => e.kind === 30078).every(isDeleted), 'the deletion arrived');
  } finally { second.close(); }
});

test('the own listings are fetched when a relay is connected: a device that lost them has them again', async () => {
  const { peers: [me], close } = await setup(['me']);
  try {
    offerListing(me);
    await me.waitFor((p) => state(p)?.listingIds.length === 1, 'published', 12000);
    const [id] = state(me).listingIds;

    await me.reload(['listings']);
    await me.waitFor((p) => state(p)?.listingIds.includes(id), 'back from the relays', 12000);
  } finally { close(); }
});

test('Delete: gone here at once, stays gone over a reload, and goes out once a relay answers', async () => {
  const { relay, peers: [me], close } = await setup(['me']);
  try {
    me.publishMission('Beach cleanup');
    await me.waitFor((p) => state(p)?.missions === 1 && !state(p).inFlight, 'published', 12000);
    const [id] = state(me).missionIds;

    relay.faults.handle = () => 'drop';
    me.send({ cmd: 'delete', kind: 'mission', id });
    await me.waitFor((p) => state(p).missions === 0, 'gone here', 3000);
    await sleep(500);
    assert.ok(!missionsOnRelay(relay).some(isDeleted), 'the relay has not heard of it');

    await me.reload();
    await sleep(3000); // the relays still hand out the mission
    assert.equal(state(me)?.missions ?? 0, 0, 'it does not come back');

    relay.faults.handle = () => 'ok';
    await sleepUntil(() => missionsOnRelay(relay).every(isDeleted), 'the deletion arrived', 30000);
    assert.equal(state(me)?.missions ?? 0, 0);
  } finally { close(); }
});
