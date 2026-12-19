/**
 * windowLock.ts — One window of this browser runs the app (Web Locks API).
 * A second one only shows where to go: it starts nothing and never takes the
 * first one's place. A link it was opened with can be left for the first one.
 * A link tapped outside the app (Android, Windows) arrives the same way, through the shell.
 */

import { shell } from './shell';

const LOCK = 'cloudatlas-window';
/** localStorage: which tab runs the app. */
const MAIN_KEY = 'cloudatlas-main-tab';
/** localStorage: a link left for that tab. */
const LINK_KEY = 'cloudatlas-handed-link';
/** sessionStorage: who this tab is; it stays across a reload, also of a tab the browser had thrown away. */
const TAB_KEY = 'cloudatlas-tab';
/** A reload asks for the lock while the page before may still hold it. */
const RELOAD_WAIT_MS = 1000;

let release: (() => void) | null = null;

/** True if this window is the one that runs the app, for as long as the page is there. */
export async function claimWindow(): Promise<boolean> {
  const granted = await new Promise<boolean>((resolve) => {
    const giveUp = new AbortController();
    const timer = setTimeout(() => giveUp.abort(), RELOAD_WAIT_MS);
    navigator.locks
      .request(LOCK, { signal: giveUp.signal }, () => {
        clearTimeout(timer);
        resolve(true);
        return new Promise<void>((done) => (release = done));
      })
      .catch(() => resolve(false));
  });
  if (!granted) return false;

  // The lock goes with the page. A page that comes back from the browser's cache has lost it and starts anew.
  window.addEventListener('pagehide', () => release?.());
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) location.reload();
  });

  const id = sessionStorage.getItem(TAB_KEY) ?? crypto.randomUUID();
  sessionStorage.setItem(TAB_KEY, id);
  localStorage.setItem(MAIN_KEY, id);
  return true;
}

/** Second window: leaves a link for the tab that runs the app. */
export function handLinkOver(path: string): void {
  localStorage.setItem(LINK_KEY, JSON.stringify({ to: localStorage.getItem(MAIN_KEY), path }));
}

/**
 * Main window: the link left for this tab, once. One that was meant for a tab that is gone is dropped: nothing opens
 * it later.
 */
export function takeHandedLink(): string | null {
  const fromShell = shell()?.takeLink();
  if (fromShell) return fromShell;
  const left = localStorage.getItem(LINK_KEY);
  if (left === null) return null;
  localStorage.removeItem(LINK_KEY);
  try {
    const { to, path } = JSON.parse(left);
    return to === sessionStorage.getItem(TAB_KEY) && typeof path === 'string' ? path : null;
  } catch {
    return null;
  }
}
