/**
 * idb.ts — Generic IndexedDB persistence layer.
 *
 * ARCHITECTURAL BOUNDARY
 * -----------------------------------------------------------------------
 * This module is the lowest-level persistence primitive in the app. It
 * knows nothing about:
 *   - what data is being stored, or why
 *   - Nostr, events, or any other domain/business model
 *   - Svelte, stores, or UI/application state
 *   - caching policy, subscriptions, or migrations tailored to one app
 *
 * It exposes only reusable IndexedDB plumbing: open a database, define
 * object stores declaratively, and perform get/set/delete/getAll/
 * getAllKeys/clear/has/count, reads through an index (getFromIndex/
 * getAllFromIndex/getAllKeysFromIndex), deleting a whole database, plus
 * raw transactions. Callers supply the schema (store names, key paths,
 * indexes) and the values to store; this module does not interpret
 * either.
 *
 * Higher-level modules (e.g. a future `nostr.ts`, `store.ts`, or an
 * orchestrating `Nostr.svelte`) are responsible for deciding what gets
 * persisted, when, and how it's shaped. This module just persists it.
 *
 * Intended usage:
 *
 *   const db = await IdbDatabase.open({
 *     name: 'my-app',
 *     version: 1,
 *     stores: [
 *       { name: 'kv', keyPath: undefined }, // out-of-line keys
 *       { name: 'records', keyPath: 'id', indexes: [{ name: 'byCreatedAt', keyPath: 'createdAt' }] },
 *     ],
 *   });
 *
 *   await db.set('kv', someValue, 'my-key');
 *   const value = await db.get('kv', 'my-key');
 * -----------------------------------------------------------------------
 */

/** Any value IndexedDB natively accepts as a key. */
export type IdbKey = IDBValidKey;

/** Declarative description of a single index on an object store. */
export interface IdbIndexConfig {
  /** Name of the index. */
  name: string;
  /** Property path(s) the index is built from. */
  keyPath: string | string[];
  /** Whether the index enforces uniqueness. Defaults to false. */
  unique?: boolean;
  /** Whether the index is multi-entry (for array-valued keyPaths). Defaults to false. */
  multiEntry?: boolean;
}

/** Declarative description of a single object store. */
export interface IdbStoreConfig {
  /** Name of the object store. */
  name: string;
  /**
   * Property path used as the in-line key, e.g. `'id'`. Omit for
   * out-of-line keys (key supplied explicitly to get/set/delete).
   */
  keyPath?: string | string[];
  /** Whether to auto-generate keys for records without one. Defaults to false. */
  autoIncrement?: boolean;
  /** Indexes to create on this store. */
  indexes?: IdbIndexConfig[];
}

/** Declarative description of an entire database: name, version, stores. */
export interface IdbSchema {
  /** IndexedDB database name. */
  name: string;
  /** Schema version. Bump this whenever `stores` changes. */
  version: number;
  /** Object stores that must exist in this database. */
  stores: IdbStoreConfig[];
}

/** Options for a bounded range read (getAll / getAllKeys). */
export interface IdbRangeOptions {
  /** Restrict results to this key range. */
  query?: IDBValidKey | IDBKeyRange;
  /** Maximum number of results to return. */
  count?: number;
}

/**
 * Wraps a raw DOMException/Event-based IndexedDB error in a real Error so
 * failures propagate with a useful message and stack trace instead of
 * being silently dropped or surfaced as an opaque Event.
 */
export class IdbError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = 'IdbError';
  }
}

function requestToPromise<T>(request: IDBRequest<T>, errorContext: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      reject(new IdbError(`${errorContext}: ${request.error?.message ?? 'unknown error'}`, request.error));
    };
  });
}

/** How long the database may take to answer before the call counts as failed. */
export const IDB_TIMEOUT_MS = 10_000;

/** A database that answers neither with a result nor with an error is an error, too. `expired` cleans up. */
function withDeadline<T>(work: Promise<T>, errorContext: string, expired: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      expired();
      reject(new IdbError(`${errorContext}: no answer from the database`));
    }, IDB_TIMEOUT_MS);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/** Resolves when a transaction completes; rejects on error or abort. */
function transactionDone(tx: IDBTransaction, errorContext: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => {
      reject(new IdbError(`${errorContext}: ${tx.error?.message ?? 'unknown error'}`, tx.error));
    };
    tx.onabort = () => {
      reject(new IdbError(`${errorContext}: transaction aborted`, tx.error));
    };
  });
}

// Concurrent-open guard: keyed by "name@version" so callers that race to
// open the same database (e.g. two components mounting at once) share a
// single underlying `indexedDB.open` call instead of racing separate
// connections against each other.
const pendingOpens = new Map<string, Promise<IDBDatabase>>();

function applySchema(db: IDBDatabase, tx: IDBTransaction, schema: IdbSchema): void {
  for (const storeConfig of schema.stores) {
    let store: IDBObjectStore;
    if (db.objectStoreNames.contains(storeConfig.name)) {
      store = tx.objectStore(storeConfig.name);
    } else {
      store = db.createObjectStore(storeConfig.name, {
        keyPath: storeConfig.keyPath,
        autoIncrement: storeConfig.autoIncrement ?? false,
      });
    }

    for (const indexConfig of storeConfig.indexes ?? []) {
      if (!store.indexNames.contains(indexConfig.name)) {
        store.createIndex(indexConfig.name, indexConfig.keyPath, {
          unique: indexConfig.unique ?? false,
          multiEntry: indexConfig.multiEntry ?? false,
        });
      }
    }
  }
}

/** Opens the raw connection; callers that race for the same name+version share it. */
function openConnection(schema: IdbSchema): Promise<IDBDatabase> {
  const cacheKey = `${schema.name}@${schema.version}`;
  let pending = pendingOpens.get(cacheKey);

  if (!pending) {
    let abandoned = false;
    const opening = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(schema.name, schema.version);

      request.onupgradeneeded = () => {
        const db = request.result;
        const tx = request.transaction;
        if (!tx) {
          reject(new IdbError('onupgradeneeded fired without an active transaction'));
          return;
        }
        try {
          applySchema(db, tx, schema);
        } catch (err) {
          reject(new IdbError('Failed to apply schema during upgrade', err));
        }
      };

      request.onsuccess = () => {
        // Too late: nobody waits for it any more.
        if (abandoned) request.result.close();
        else resolve(request.result);
      };

      request.onerror = () => {
        reject(new IdbError(`Failed to open database "${schema.name}": ${request.error?.message ?? 'unknown error'}`, request.error));
      };

      request.onblocked = () => {
        reject(new IdbError(`Open of database "${schema.name}" is blocked by another open connection`));
      };
    });

    pending = withDeadline(opening, `open() of "${schema.name}"`, () => (abandoned = true)).finally(() => {
      pendingOpens.delete(cacheKey);
    });
    pendingOpens.set(cacheKey, pending);
  }

  return pending;
}

/**
 * Thin, promise-based wrapper around one IndexedDB database.
 *
 * Instances are created via `IdbDatabase.open(schema)`, never directly.
 * All methods operate on store names declared in the schema the database
 * was opened with; this class does not know or care what's stored inside
 * them.
 *
 * Every operation goes through `runTransaction`, which gives the database
 * IDB_TIMEOUT_MS to answer. A connection that did not, or that the browser
 * closed, is dropped: the next operation opens a new one.
 */
export class IdbDatabase {
  private closed = false;
  private db: IDBDatabase | null = null;

  private constructor(private readonly schema: IdbSchema, first: IDBDatabase) {
    this.adopt(first);
  }

  private adopt(db: IDBDatabase): IDBDatabase {
    this.db = db;
    db.onclose = () => this.drop(db);
    // Another connection (e.g. a newer tab) requesting a version upgrade: close so it can proceed.
    db.onversionchange = () => this.drop(db);
    return db;
  }

  private drop(db: IDBDatabase): void {
    if (this.db === db) this.db = null;
    db.close();
  }

  /**
   * Opens a connection to the database described by `schema`.
   * Concurrent calls for the same name+version share one underlying
   * `indexedDB.open` call.
   */
  static open(schema: IdbSchema): Promise<IdbDatabase> {
    return openConnection(schema).then((db) => new IdbDatabase(schema, db));
  }

  /**
   * Deletes the whole database `name`. Resolves once it is gone (also when
   * it never existed). If another connection still holds it open the
   * request waits until that connection closes, so callers that must not
   * wait should not await the returned promise.
   */
  static deleteDatabase(name: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(name);
      request.onsuccess = () => resolve();
      request.onerror = () => {
        reject(new IdbError(`Failed to delete database "${name}": ${request.error?.message ?? 'unknown error'}`, request.error));
      };
    });
  }

  /** Retrieves the value stored under `key` in `storeName`, or `undefined` if absent. */
  get<T>(storeName: string, key: IdbKey): Promise<T | undefined> {
    return this.runTransaction(storeName, 'readonly', (tx) => 
      requestToPromise<T | undefined>(tx.objectStore(storeName).get(key) as IDBRequest<T | undefined>, `get() on "${storeName}"`), `get() on "${storeName}"`);
  }

  /**
   * Writes `value` into `storeName`, creating or overwriting the record.
   * Pass `key` explicitly for stores with out-of-line keys; omit it for
   * stores whose `keyPath`/`autoIncrement` supplies the key.
   * Resolves with the key the record was stored under.
   */
  set<T>(storeName: string, value: T, key?: IdbKey): Promise<IdbKey> {
    return this.runTransaction(storeName, 'readwrite', (tx) => {
      const store = tx.objectStore(storeName);
      return requestToPromise(key === undefined ? store.put(value) : store.put(value, key), `set() on "${storeName}"`);
    }, `set() on "${storeName}"`);
  }

  /** Deletes the record stored under `key` in `storeName`, if present. */
  delete(storeName: string, key: IdbKey): Promise<void> {
    return this.runTransaction(storeName, 'readwrite', async (tx) => {
      await requestToPromise(tx.objectStore(storeName).delete(key), `delete() on "${storeName}"`);
    }, `delete() on "${storeName}"`);
  }

  /** Returns all values in `storeName`, optionally bounded by a key range and/or count. */
  getAll<T>(storeName: string, options?: IdbRangeOptions): Promise<T[]> {
    return this.runTransaction(storeName, 'readonly', (tx) =>
      requestToPromise(tx.objectStore(storeName).getAll(options?.query, options?.count) as IDBRequest<T[]>, `getAll() on "${storeName}"`), `getAll() on "${storeName}"`);
  }

  /** Returns all keys in `storeName`, optionally bounded by a key range and/or count. */
  getAllKeys(storeName: string, options?: IdbRangeOptions): Promise<IdbKey[]> {
    return this.runTransaction(storeName, 'readonly', (tx) =>
      requestToPromise(tx.objectStore(storeName).getAllKeys(options?.query, options?.count), `getAllKeys() on "${storeName}"`), `getAllKeys() on "${storeName}"`);
  }

  /** Removes every record from `storeName`. */
  clear(storeName: string): Promise<void> {
    return this.runTransaction(storeName, 'readwrite', async (tx) => {
      await requestToPromise(tx.objectStore(storeName).clear(), `clear() on "${storeName}"`);
    }, `clear() on "${storeName}"`);
  }

  /** Returns whether a record exists under `key` in `storeName`. */
  has(storeName: string, key: IdbKey): Promise<boolean> {
    return this.runTransaction(storeName, 'readonly', (tx) =>
      requestToPromise(tx.objectStore(storeName).count(key), `has() on "${storeName}"`).then((count) => count > 0), `has() on "${storeName}"`);
  }

  /** Returns the number of records in `storeName`, optionally only those within a key range. */
  count(storeName: string, query?: IDBValidKey | IDBKeyRange): Promise<number> {
    return this.runTransaction(storeName, 'readonly', (tx) =>
      requestToPromise(tx.objectStore(storeName).count(query), `count() on "${storeName}"`), `count() on "${storeName}"`);
  }

  /** Returns the first record whose key in index `indexName` matches `query`, or `undefined`. */
  getFromIndex<T>(storeName: string, indexName: string, query: IDBValidKey | IDBKeyRange): Promise<T | undefined> {
    return this.runTransaction(storeName, 'readonly', (tx) =>
      requestToPromise(tx.objectStore(storeName).index(indexName).get(query) as IDBRequest<T | undefined>, `getFromIndex() on "${storeName}.${indexName}"`), `getFromIndex() on "${storeName}.${indexName}"`);
  }

  /** Returns all records of `storeName` in the order of index `indexName`, optionally bounded by an index-key range and/or count. */
  getAllFromIndex<T>(storeName: string, indexName: string, options?: IdbRangeOptions): Promise<T[]> {
    return this.runTransaction(storeName, 'readonly', (tx) =>
      requestToPromise(tx.objectStore(storeName).index(indexName).getAll(options?.query, options?.count) as IDBRequest<T[]>, `getAllFromIndex() on "${storeName}.${indexName}"`), `getAllFromIndex() on "${storeName}.${indexName}"`);
  }

  /** Returns the primary keys of the records matching an index-key range, in the order of index `indexName`. */
  getAllKeysFromIndex(storeName: string, indexName: string, options?: IdbRangeOptions): Promise<IdbKey[]> {
    return this.runTransaction(storeName, 'readonly', (tx) =>
      requestToPromise(tx.objectStore(storeName).index(indexName).getAllKeys(options?.query, options?.count), `getAllKeysFromIndex() on "${storeName}.${indexName}"`), `getAllKeysFromIndex() on "${storeName}.${indexName}"`);
  }

  /**
   * Runs `executor` inside a single IndexedDB transaction spanning
   * `storeNames`, for callers that need multiple operations to commit or
   * abort atomically together. `executor` receives the live transaction
   * and must perform its IDBObjectStore calls synchronously against it
   * (per IndexedDB's rules, the transaction auto-closes once the current
   * task yields with no pending requests) but may return a promise that
   * resolves once its own async bookkeeping (e.g. awaiting request
   * results) is done. The overall promise resolves once the transaction
   * completes and rejects on error, abort or after IDB_TIMEOUT_MS without
   * an answer.
   */
  async runTransaction<T>(
    storeNames: string | string[],
    mode: IDBTransactionMode,
    executor: (tx: IDBTransaction) => Promise<T> | T,
    errorContext = 'runTransaction()',
  ): Promise<T> {
    if (this.closed) throw new IdbError('Database connection is closed');
    const db = this.db ?? this.adopt(await openConnection(this.schema));

    let tx: IDBTransaction;
    try {
      tx = db.transaction(storeNames, mode);
    } catch (err) {
      // The browser is closing this connection and has not said so yet.
      this.drop(db);
      throw new IdbError(`${errorContext}: the connection is gone`, err);
    }

    // Started at once, inside this task: the transaction closes with the task if nothing was asked of it.
    const result = new Promise<T>((resolve) => resolve(executor(tx)));
    const work = Promise.all([result, transactionDone(tx, errorContext)]).then(([value]) => value);

    return withDeadline(work, errorContext, () => {
      try {
        tx.abort();
      } catch {
        // Already over.
      }
      this.drop(db);
    });
  }

  /** Closes the underlying connection. Safe to call multiple times. */
  close(): void {
    this.closed = true;
    if (this.db) this.drop(this.db);
  }
}
