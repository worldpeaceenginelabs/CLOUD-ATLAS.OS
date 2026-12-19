// What the app shells ask before the app may create a key, and what a restored key leaves behind.
import 'fake-indexeddb/auto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { nsecEncode } from 'nostr-tools/nip19';
import { exportNsec, firstStartStep, getKeypair, markKeyBackedUp, restoreKey } from '../src/orchestrator/keyManager';

// One run in order: the module keeps the key it has read, and the database lives as long as the process.
test('first start: choose, then back up, then nothing to ask; a restored key counts as backed up', async () => {
  assert.equal(await firstStartStep(), 'choose');

  const created = await getKeypair();
  assert.equal(await firstStartStep(), 'backup', 'a key exists, but was not backed up yet');

  await markKeyBackedUp();
  assert.equal(await firstStartStep(), null);

  const before = await exportNsec();
  assert.equal(await restoreKey('not a key'), 'invalid');
  assert.equal(await exportNsec(), before, 'an invalid key changes nothing');

  const other = generateSecretKey();
  assert.equal(await restoreKey(nsecEncode(other)), 'ok');
  assert.equal((await getKeypair()).pk, getPublicKey(other));
  assert.notEqual((await getKeypair()).pk, created.pk);
  assert.equal(await firstStartStep(), null);
});
