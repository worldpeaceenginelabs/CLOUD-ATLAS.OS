/**
 * shell.ts — The app around the page (Android, Windows) as `window.CaosShell`. In a browser there is none.
 * It is what the page cannot do by itself: notify with the system's sound, hand over
 * links that were tapped outside (Android), take the public key for the user agent, hear when a LIVE ride runs, keep
 * the private key in the system's key store and hear that the web app runs.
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
}

export const shell = (): Shell | undefined => (globalThis as { CaosShell?: Shell }).CaosShell;

/** Tells the app that the web app runs, with the addresses of the relay list. */
export const reportStarted = () => shell()?.started(JSON.stringify(relays.map(([url]) => url)));
