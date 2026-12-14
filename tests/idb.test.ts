// The database wrapper: a database that answers neither with a result nor with an error counts as failed.
import 'fake-indexeddb/auto';
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { IdbDatabase, IdbError, IDB_TIMEOUT_MS } from '../src/idb';

const schema = { name: 'deadline', version: 1, stores: [{ name: 'things', keyPath: 'id' }] };
const silentRequest = () => ({}) as IDBOpenDBRequest;
const settle = () => new Promise((r) => setImmediate(r));

test('an open that never answers fails after the time limit; the next one opens', async (t) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const open = t.mock.method(indexedDB, 'open', silentRequest);
  const failed = assert.rejects(IdbDatabase.open(schema), (e) => e instanceof IdbError && /no answer/.test(e.message));
  mock.timers.tick(IDB_TIMEOUT_MS);
  await failed;
  open.mock.restore();
  mock.timers.reset();
  assert.ok(await IdbDatabase.open(schema));
});

test('a call that never answers fails after the time limit; the connection is opened again', async () => {
  const db = await IdbDatabase.open(schema);
  await db.set('things', { id: 'a' });
  const stuck = (db as any).db;
  // A connection that takes the request and never says anything.
  stuck.transaction = () => ({ objectStore: () => ({ get: () => ({}) }), abort: () => {} });

  mock.timers.enable({ apis: ['setTimeout'] });
  const failed = assert.rejects(db.get('things', 'a'), (e) => e instanceof IdbError && /no answer/.test(e.message));
  await settle();
  mock.timers.tick(IDB_TIMEOUT_MS);
  await failed;
  mock.timers.reset();

  assert.deepEqual(await db.get('things', 'a'), { id: 'a' });
});
