/**
 * shell.ts — The app around the page (Android, Windows) as `window.CaosShell`. In a browser there is none.
 * It is what the page cannot do by itself: take the public key for the user agent, keep the private key in the
 * system's key store, hear that the web app runs, and tell the diagnosis about the app and save its file. The Android
 * app can also notify with the system's sound, hand over links that were tapped outside and hear when a LIVE ride
 * runs or its last message waits. And it says what the page runs on (see platform()).
 */

import relays from '../../update/relays.json';

/** What the page runs on: one of the two apps, Safari and the like on an iPhone or iPad, or any other browser. */
export type Platform = 'android' | 'windows' | 'ios' | 'browser';

export interface Shell {
  /** The web app runs: the app keeps this version from now on and saves the relay list for its update search. */
  started(relays: string): void;
  /** The page's public key, hex; the app adds it to its user agent. */
  identify(pubkey: string): void;
  /** The stored key record (JSON text), decrypted by the system's key store; empty if there is none or it cannot be read. */
  loadKey(): string;
  /** Stores the key record, encrypted by the system's key store; false if it could not be stored. */
  saveKey(record: string): boolean;
  /** JSON `{platform, version, update, device}`: the app, its version, the update that runs and the device. */
  info(): string;
  /** Writes a text file into the downloads folder; empty if saved, else why not. */
  save(name: string, text: string): string;
}

/** What only the Android app has. */
export interface AndroidShell extends Shell {
  /** "LIVE update" with the system's notification sound; nothing while the app is in the foreground. */
  alert(): void;
  /** The link that was tapped outside and waits for the page, once; empty if there is none. */
  takeLink(): string;
  /**
   * `ride`: a LIVE ride runs, no update is taken then. `sending`: its last message still waits. While neither is so,
   * the app lets the phone and the page rest in the background.
   */
  live(ride: boolean, sending: boolean): void;
}

export const shell = (): Shell | undefined => (globalThis as { CaosShell?: Shell }).CaosShell;

/** The app is asked once which one it is; the answer is remembered as long as the page runs. */
let appPlatform: 'android' | 'windows' | undefined;

/** Only iOS and iPadOS have both: Safari on a Mac knows `GestureEvent` too, but not this CSS property. */
const isIOS = () => 'GestureEvent' in window && CSS.supports('-webkit-touch-callout', 'none');

export function platform(): Platform {
  const app = shell();
  if (app) return (appPlatform ??= JSON.parse(app.info()).platform === 'Android' ? 'android' : 'windows');
  return isIOS() ? 'ios' : 'browser';
}

/** The app, but only if it is the Android app: the only way to what `AndroidShell` adds. */
export const androidShell = (): AndroidShell | undefined =>
  shell() && platform() === 'android' ? (shell() as AndroidShell) : undefined;

/** Hands the app the addresses of the relay list, for its update search; each call also says that the web app runs. */
export const reportRelays = (urls: string[]) => shell()?.started(JSON.stringify(urls));

/** First of all at the start: the web app runs. The list it starts with goes along until the current one is loaded. */
export const reportStarted = () => reportRelays(relays.map(([url]) => url as string));
