/**
 * shell.ts — The app around the page (Android, Windows) as `window.CaosShell`. In a browser there is none.
 * It is what the page cannot do by itself: notify with the system's sound, say if the screen is away, hand over
 * links that were tapped outside (Android), take the public key for the user agent, hear when a LIVE ride runs and keep
 * the private key in the system's key store.
 */

export interface Shell {
  /** "LIVE update" with the system's notification sound. */
  alert(): void;
  /** The screen is not showing the app. */
  hidden(): boolean;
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
