// The LIVE flow end to end: the real Orchestrator.svelte in several processes against a test relay.
// Tests marked KNOWN FLAW pin down today's behaviour that the later fixes (points 1, 2, 11) change on purpose.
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
    assert.equal(driver.live.awaitingConfirmation, false);

    driver.click('Accept');
    await rider.waitFor((p) => p.live?.status === 'matched', 'rider matched');
    await driver.waitFor((p) => p.live?.status === 'matched', 'driver matched');

    const riderKey = claims(relay, 'need-')[0].pubkey;
    const driverKey = claims(relay, 'offer-')[0].pubkey;
    assert.equal(rider.live.peerPubkey, driverKey);
    assert.equal(driver.live.peerPubkey, riderKey);
    assert.equal(driver.live.offer.requestId, rider.live.id, 'the matched ride stays visible to the driver');
    assert.ok(driver.states.some((st) => st.live?.awaitingConfirmation === true), 'the driver passed through "awaiting confirmation"');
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

test('KNOWN FLAW (point 11): the rider cancels, the driver keeps showing the request', async () => {
  const { peers: [rider, driver], close } = await setup(['rider', 'driver']);
  try {
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');
    driver.submit('offer', DRIVER_CONTENT);
    await driver.waitFor((p) => p.live?.offer, 'offer');

    rider.click(null);
    await rider.waitFor((p) => p.live === null, 'rider session gone');
    await sleep(1500);
    assert.ok(driver.live.offer, 'today the driver is not told and still offers the cancelled request');
  } finally { close(); }
});

import { stranger } from './harness.mjs';

test('KNOWN FLAW (point 1): a stranger\'s claim "matched, winner = driver" makes the driver matched without ever accepting', async () => {
  const { relay, peers: [driver], close } = await setup(['driver']);
  try {
    driver.submit('offer', DRIVER_CONTENT);
    await driver.waitFor((p) => p.live?.status === 'searching', 'driver searching');
    const mine = await claimOnRelay(relay, 'offer-');
    const driverKey = mine.pubkey;
    const cell = mine.tags.find((t) => t[0] === 'g')[1];

    const fake = stranger(relay.port);
    await fake.claim({ d: 'live-requester-fake', t: 'need-ridehailing', g: cell, body: { status: 'matched', winnerPubkey: driverKey, location: RIDER_CONTENT.location } });

    await driver.waitFor((p) => p.live?.status === 'matched', 'driver falsely matched');
    assert.equal(driver.live.peerPubkey, fake.pubkey);
  } finally { close(); }
});

test('KNOWN FLAW (point 2): a stranger\'s accept message takes over the rider\'s request', async () => {
  const { relay, peers: [rider], close } = await setup(['rider']);
  try {
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');
    const riderKey = (await claimOnRelay(relay, 'need-')).pubkey;

    const fake = stranger(relay.port);
    await fake.dm({ to: riderKey, body: { type: 'accept', requestId: rider.live.id } });

    await rider.waitFor((p) => p.live?.status === 'matched', 'rider matched with a stranger');
    assert.equal(rider.live.peerPubkey, fake.pubkey);
  } finally { close(); }
});

// ─── Step 1: a message counts as delivered only when at least two relays answered OK ───

test('a claim that fewer than two relays confirm is not reliably out: the search ends', async () => {
  const { relay, peers: [rider], close } = await setup(['rider']);
  try {
    // Only one of the seven relay URLs answers.
    relay.faults.handle = (url) => (url.includes('nos.lol') ? 'ok' : 'silent');
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'expired', 'search ended', 15000);
  } finally { close(); }
});

test('two answering relays are enough', async () => {
  const { relay, peers: [rider], close } = await setup(['rider']);
  try {
    relay.faults.handle = (url) => (url.includes('nos.lol') || url.includes('nostr.mom') ? 'ok' : 'silent');
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'searching');
    await sleep(6500);
    assert.equal(rider.live.status, 'searching', 'the claim was confirmed, the session goes on');
  } finally { close(); }
});

test('an accept message that is lost: after the wait the driver can accept again', async () => {
  const { relay, peers: [rider, driver], close } = await setup(['rider', 'driver']);
  try {
    rider.submit('search', RIDER_CONTENT);
    await rider.waitFor((p) => p.live?.status === 'searching', 'rider searching');
    driver.submit('offer', DRIVER_CONTENT);
    await driver.waitFor((p) => p.live?.offer, 'offer');

    relay.faults.handle = (_url, e) => (e.kind === 14 ? 'drop' : 'ok');
    driver.click('Accept');
    await driver.waitFor((p) => p.live?.awaitingConfirmation === true, 'waiting');
    await driver.waitFor((p) => p.live?.awaitingConfirmation === false, 'released after the wait', 9000);
    assert.ok(driver.live.offer, 'the rider is still offered');
    assert.equal(rider.live.status, 'searching');

    relay.faults.handle = () => 'ok';
    driver.click('Accept');
    await rider.waitFor((p) => p.live?.status === 'matched', 'rider matched on the second try');
  } finally { close(); }
});
