/**
 * shell.ts — The app around the page (Android, Windows) as `window.CaosShell`. In a browser there is none.
 * It is what the page cannot do by itself: notify with the system's sound, hand over
 * links that were tapped outside (Android), take the public key for the user agent, hear when a LIVE ride runs, keep
 * the private key in the system's key store, hear that the web app runs, and tell the diagnosis about the app and
 * save its file.
 */

import relays from '../../update/relays.json';

export interface Shell {
  /** "LIVE update" with the system's notification sound; nothing while the app is in the foreground. */
  alert(): void;
  /** The web app runs: the app keeps this version from now on and saves the relay list for its update search. */
  started(relays: string): void;
  /** The link that was tapped outside and waits for the page, once; empty if there is none. Only the Android app has it. */
  takeLink?(): string;
  /** The page's public key, hex; the app adds it to its user agent. */
  identify(pubkey: string): void;
  /** A LIVE ride starts or ends; no update is taken while one runs. */
  live(busy: boolean): void;
  /** The stored key record (JSON text), decrypted by the system's key store; empty if there is none or it cannot be read. */
  loadKey(): string;
  /** Stores the key record, encrypted by the system's key store; false if it could not be stored. */
  saveKey(record: string): boolean;
  /** JSON `{platform, version, update, device}`: the app, its version, the update that runs and the device. */
  info(): string;
  /** Writes a text file into the downloads folder; empty if saved, else why not. */
  save(name: string, text: string): string;
}

export const shell = (): Shell | undefined => (globalThis as { CaosShell?: Shell }).CaosShell;

/** Hands the app the addresses of the relay list, for its update search; each call also says that the web app runs. */
export const reportRelays = (urls: string[]) => shell()?.started(JSON.stringify(urls));

/** First of all at the start: the web app runs. The list it starts with goes along until the current one is loaded. */
export const reportStarted = () => reportRelays(relays.map(([url]) => url as string));
