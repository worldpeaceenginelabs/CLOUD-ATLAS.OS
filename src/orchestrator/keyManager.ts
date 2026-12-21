/**
 * keyManager.ts — Single persistent Nostr keypair for this app.
 *
 * On first call, generates a keypair and stores it. Subsequent calls (this
 * session or a later one) return the cached/persisted keypair. Secret keys
 * aren't natively structured-clone-safe across every environment, so they
 * are stored hex-encoded and decoded back into a Uint8Array on read.
 *
 * WHERE THE KEY LIVES
 * The key is one record: secret key and public key, so the two can never
 * part. In the apps (Android,
 * Windows) the record is kept by the shell in the system's key store
 * (shell.ts: loadKey / saveKey), so it does not lie in the app's data in
 * plain text. In the browser it is kept in IndexedDB. readRecord() and
 * writeRecord() are the only places that know the difference.
 *
 * Importing a key (restoreKey) replaces the stored one. The running
 * NostrClient keeps using the key it was created with — the app has to be
 * reloaded for the new key to take effect.
 *
 * firstStartStep() tells the app shells whether to ask a person, before the app
 * may create a key. A record that is missing, cannot be read or does not look
 * right counts as no key.
 */

import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { decode, nsecEncode } from 'nostr-tools/nip19';
import { IdbDatabase } from '../idb';
import { shell } from '../shared/shell';

const DB_NAME = 'app-identity';
const DB_VERSION = 1;
const STORE_NAME = 'kv';
const KEYPAIR_KEY = 'nostr-keypair';

interface StoredKeypair {
  /** Secret key, hex-encoded. */
  sk: string;
  /** Public key, hex (as returned by nostr-tools' getPublicKey). */
  pk: string;
}

const HEX64 = /^[0-9a-f]{64}$/;

type Keypair = { sk: Uint8Array; pk: string };

let cached: Keypair | null = null;
let pending: Promise<Keypair> | null = null;
let dbPromise: Promise<IdbDatabase> | null = null;

function getDb(): Promise<IdbDatabase> {
  if (!dbPromise) {
    dbPromise = IdbDatabase.open({
      name: DB_NAME,
      version: DB_VERSION,
      stores: [{ name: STORE_NAME }], // out-of-line key (KEYPAIR_KEY, passed explicitly)
    });
  }
  return dbPromise;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function fromHex(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.substring(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/** The record if it looks right (both keys 64 hex characters), else null. */
function validRecord(record: unknown): StoredKeypair | null {
  const { sk, pk } = (record ?? {}) as Partial<StoredKeypair>;
  return HEX64.test(sk as string) && HEX64.test(pk as string) ? { sk: sk as string, pk: pk as string } : null;
}

/** The stored record, or null if there is none (or it cannot be read or does not look right). */
async function readRecord(): Promise<StoredKeypair | null> {
  const app = shell();
  if (app) {
    const text = app.loadKey();
    if (!text) return null;
    try {
      return validRecord(JSON.parse(text));
    } catch {
      return null;
    }
  }

  const db = await getDb();
  return validRecord(await db.get<StoredKeypair>(STORE_NAME, KEYPAIR_KEY));
}

/** Replaces the stored record; throws if it could not be stored. */
async function writeRecord(record: StoredKeypair): Promise<void> {
  const app = shell();
  if (app) {
    if (!app.saveKey(JSON.stringify(record))) throw new Error('The shell could not store the key');
    return;
  }

  const db = await getDb();
  await db.set<StoredKeypair>(STORE_NAME, record, KEYPAIR_KEY);
}

/**
 * Get the app's Nostr keypair. Loads the stored one if there is one,
 * otherwise generates and persists a new one. Cached in memory after
 * the first call within a session.
 */
export async function getKeypair(): Promise<Keypair> {
  if (cached) return cached;
  // One run at a time: two quick calls must not create two keys.
  pending ??= loadOrCreate().finally(() => (pending = null));
  return pending;
}

async function loadOrCreate(): Promise<Keypair> {
  const stored = await readRecord();

  if (stored) {
    cached = { sk: fromHex(stored.sk), pk: stored.pk };
    return cached;
  }

  // First run — generate and persist.
  const sk = generateSecretKey();
  const pk = getPublicKey(sk);
  await writeRecord({ sk: toHex(sk), pk });

  cached = { sk, pk };
  return cached;
}

/**
 * Reads a key from what a person pastes: an `nsec…` or 64 hex characters.
 * Null if it is neither, or if it is not a usable secret key (for example all zeros).
 */
function parseSecretKey(input: string): Keypair | null {
  const value = input.trim();

  try {
    let sk: Uint8Array;
    if (/^[0-9a-fA-F]{64}$/.test(value)) {
      sk = fromHex(value.toLowerCase());
    } else {
      const decoded = decode(value);
      if (decoded.type !== 'nsec') return null;
      sk = decoded.data;
    }
    return { sk, pk: getPublicKey(sk) };
  } catch {
    return null;
  }
}

/** Replaces the stored keypair with what a person pastes. */
export async function restoreKey(input: string): Promise<'ok' | 'invalid' | 'failed'> {
  const pair = parseSecretKey(input);
  if (!pair) return 'invalid';

  try {
    await writeRecord({ sk: toHex(pair.sk), pk: pair.pk });
    cached = pair;
    return 'ok';
  } catch (error) {
    console.warn('[keyManager] Could not save the key:', error);
    return 'failed';
  }
}

/**
 * What the app shells ask before the app starts, without creating a key:
 * 'choose' — there is no usable key (start fresh or bring one),
 * null     — nothing to ask.
 */
export async function firstStartStep(): Promise<'choose' | null> {
  return (await readRecord()) ? null : 'choose';
}

/** The current secret key as `nsec…`, for backing it up. */
export async function exportNsec(): Promise<string> {
  const { sk } = await getKeypair();
  return nsecEncode(sk);
}
