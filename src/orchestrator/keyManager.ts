/**
 * keyManager.ts — Single persistent Nostr keypair for this app.
 *
 * On first call, generates a keypair and stores it. Subsequent calls (this
 * session or a later one) return the cached/persisted keypair. Secret keys
 * aren't natively structured-clone-safe across every environment, so they
 * are stored hex-encoded and decoded back into a Uint8Array on read.
 *
 * WHERE THE KEY LIVES
 * The key is one record: secret key, public key and the mark that the key
 * was backed up, so the three can never part. In the apps (Android,
 * Windows) the record is kept by the shell in the system's key store
 * (shell.ts: loadKey / saveKey), so it does not lie in the app's data in
 * plain text. In the browser it is kept in IndexedDB. readRecord() and
 * writeRecord() are the only places that know the difference.
 *
 * Importing a key (restoreKey) replaces the stored one. The running
 * NostrClient keeps using the key it was created with — the app has to be
 * reloaded for the new key to take effect.
 *
 * firstStartStep() tells the app shells what to ask a person before the app
 * may create a key.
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
  /** The person has saved the key somewhere. */
  backedUp: boolean;
}

let cached: { sk: Uint8Array; pk: string } | null = null;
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

/** The stored record, or null if there is none (or the shell cannot read it any more). */
async function readRecord(): Promise<StoredKeypair | null> {
  const app = shell();
  if (app) {
    const text = app.loadKey();
    return text ? (JSON.parse(text) as StoredKeypair) : null;
  }

  const db = await getDb();
  return (await db.get<StoredKeypair>(STORE_NAME, KEYPAIR_KEY)) ?? null;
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
export async function getKeypair(): Promise<{ sk: Uint8Array; pk: string }> {
  if (cached) return cached;

  const stored = await readRecord();

  if (stored) {
    cached = { sk: fromHex(stored.sk), pk: stored.pk };
    return cached;
  }

  // First run — generate and persist.
  const sk = generateSecretKey();
  const pk = getPublicKey(sk);
  await writeRecord({ sk: toHex(sk), pk, backedUp: false });

  cached = { sk, pk };
  return cached;
}

/** Reads a secret key from what a person pastes: an `nsec…` or 64 hex characters. Null if it is neither. */
function parseSecretKey(input: string): Uint8Array | null {
  const value = input.trim();

  if (/^[0-9a-fA-F]{64}$/.test(value)) return fromHex(value.toLowerCase());

  try {
    const decoded = decode(value);
    return decoded.type === 'nsec' ? decoded.data : null;
  } catch {
    return null;
  }
}

/**
 * Replaces the stored keypair with what a person pastes. A key someone has
 * pasted is one they have, so it counts as backed up.
 */
export async function restoreKey(input: string): Promise<'ok' | 'invalid' | 'failed'> {
  const sk = parseSecretKey(input);
  if (!sk) return 'invalid';

  try {
    const pk = getPublicKey(sk);
    await writeRecord({ sk: toHex(sk), pk, backedUp: true });
    cached = { sk, pk };
    return 'ok';
  } catch (error) {
    console.warn('[keyManager] Could not save the key:', error);
    return 'failed';
  }
}

/** The person has saved the key somewhere. */
export async function markKeyBackedUp(): Promise<void> {
  const { sk, pk } = await getKeypair();
  await writeRecord({ sk: toHex(sk), pk, backedUp: true });
}

/**
 * What the app shells ask before the app starts, without creating a key:
 * 'choose' — there is no key yet (start fresh or bring one),
 * 'backup' — there is a key that was not backed up yet,
 * null     — nothing to ask.
 */
export async function firstStartStep(): Promise<'choose' | 'backup' | null> {
  const stored = await readRecord();
  if (!stored) return 'choose';
  return stored.backedUp ? null : 'backup';
}

/** The current secret key as `nsec…`, for backing it up. */
export async function exportNsec(): Promise<string> {
  const { sk } = await getKeypair();
  return nsecEncode(sk);
}
