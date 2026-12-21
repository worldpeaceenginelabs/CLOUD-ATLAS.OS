// The apps keep the key in the system's key store: keyManager asks the shell and never touches IndexedDB (there is none here).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { nsecEncode } from 'nostr-tools/nip19';
import { exportNsec, firstStartStep, getKeypair, restoreKey } from '../src/orchestrator/keyManager';

let stored = '';
let storing = true;
(globalThis as { CaosShell?: unknown }).CaosShell = {
  loadKey: () => stored,
  saveKey: (record: string) => {
    if (storing) stored = record;
    return storing;
  },
};

// One run in order: the module keeps the key it has read.
test('shell: the key record lives in the shell; a key that cannot be stored or read is not taken for granted', async () => {
  assert.equal(await firstStartStep(), 'choose');

  const [created, again] = await Promise.all([getKeypair(), getKeypair()]);
  assert.equal(again.pk, created.pk, 'two quick calls make one key');
  assert.deepEqual(JSON.parse(stored).pk, created.pk);
  assert.equal(await firstStartStep(), null);

  const other = generateSecretKey();
  storing = false;
  assert.equal(await restoreKey(nsecEncode(other)), 'failed');
  assert.equal(JSON.parse(stored).pk, created.pk, 'a key that could not be stored changes nothing');
  assert.equal((await getKeypair()).pk, created.pk);

  storing = true;
  assert.equal(await restoreKey(nsecEncode(other)), 'ok');
  assert.equal(JSON.parse(stored).pk, getPublicKey(other));
  assert.equal(await exportNsec(), nsecEncode(other));
  assert.equal(await firstStartStep(), null);

  stored = '';
  assert.equal(await firstStartStep(), 'choose', 'a record the shell cannot read counts as no key');

  stored = '{"sk":"nope","pk":"nope"}';
  assert.equal(await firstStartStep(), 'choose', 'a record that does not look right counts as no key');
  stored = 'not json';
  assert.equal(await firstStartStep(), 'choose', 'so does one that cannot be parsed');
});
