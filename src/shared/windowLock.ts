/**
 * windowLock.ts — One window of this browser runs the app (Web Locks API).
 * A second one only shows where to go: it starts nothing and never takes the
 * first one's place. A link it was opened with can be left for the first one.
 *
 * Without Web Locks (very old browsers, tests) every window runs the app.
 */

const LOCK = 'cloudatlas-window';
/** localStorage: which tab runs the app. */
const MAIN_KEY = 'cloudatlas-main-tab';
/** localStorage: a link left for that tab. */
const LINK_KEY = 'cloudatlas-handed-link';
/** sessionStorage: who this tab is; it stays across a reload, also of a tab the browser had thrown away. */
const TAB_KEY = 'cloudatlas-tab';
/** A reload asks for the lock while the page before may still hold it. */
const RELOAD_WAIT_MS = 1000;

/** Storage may be switched off: then nothing is remembered. */
function read(store: () => Storage, key: string): string | null {
  try {
    return store().getItem(key);
  } catch {
    return null;
  }
}

function write(store: () => Storage, key: string, value: string | null): void {
  try {
    if (value === null) store().removeItem(key);
    else store().setItem(key, value);
  } catch {
    // Without storage a link cannot be handed over.
  }
}

const shared = () => localStorage;
const tab = () => sessionStorage;

let release: (() => void) | null = null;

/** True if this window is the one that runs the app, for as long as the page is there. */
export async function claimWindow(): Promise<boolean> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;

  if (locks) {
    const granted = await new Promise<boolean>((resolve) => {
      const giveUp = new AbortController();
      const timer = setTimeout(() => giveUp.abort(), RELOAD_WAIT_MS);
      locks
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
  }

  const id = read(tab, TAB_KEY) ?? crypto.randomUUID();
  write(tab, TAB_KEY, id);
  write(shared, MAIN_KEY, id);
  return true;
}

/** Second window: leaves a link for the tab that runs the app. */
export function handLinkOver(path: string): void {
  write(shared, LINK_KEY, JSON.stringify({ to: read(shared, MAIN_KEY), path }));
}

/**
 * Main window: the link left for this tab, once. One that was meant for a tab that is gone is dropped: nothing opens
 * it later.
 */
export function takeHandedLink(): string | null {
  const left = read(shared, LINK_KEY);
  if (left === null) return null;
  write(shared, LINK_KEY, null);
  try {
    const { to, path } = JSON.parse(left);
    return to === read(tab, TAB_KEY) && typeof path === 'string' ? path : null;
  } catch {
    return null;
  }
}
