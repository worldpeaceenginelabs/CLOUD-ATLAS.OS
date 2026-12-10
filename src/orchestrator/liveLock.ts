/**
 * liveLock.ts — One window runs the LIVE session. The lock (Web Locks API)
 * is held for as long as a session is on this window's hands; another
 * window that finds the lock taken offers "take over here", which steals it.
 * The window that lost it must stop at once without ending anything: the
 * session lives on in the other one.
 *
 * Without Web Locks (very old browsers, tests) every window gets the lock.
 */

const NAME = 'cloudatlas-live-session';

let release: (() => void) | null = null;
let held = false;

function locks(): LockManager | null {
  try {
    return typeof navigator !== 'undefined' && navigator.locks ? navigator.locks : null;
  } catch {
    return null;
  }
}

export function holdsLiveLock(): boolean {
  return held;
}

/**
 * Takes the lock. Without `steal` it fails when another window holds it. `onLost` is
 * called when another window takes it over later.
 */
export async function acquireLiveLock(steal: boolean, onLost: () => void): Promise<boolean> {
  if (held) return true;

  const manager = locks();
  if (!manager) {
    held = true;
    return true;
  }

  return new Promise<boolean>((resolve) => {
    manager
      .request(NAME, steal ? { steal: true } : { ifAvailable: true }, async (lock) => {
        if (!lock) {
          resolve(false);
          return;
        }
        held = true;
        resolve(true);
        await new Promise<void>((done) => {
          release = done;
        });
      })
      .then(
        () => {
          held = false;
          release = null;
        },
        () => {
          // Stolen by another window.
          const wasHeld = held;
          held = false;
          release = null;
          if (wasHeld) onLost();
          else resolve(false);
        },
      );
  });
}

export function releaseLiveLock(): void {
  const done = release;
  release = null;
  held = false;
  done?.();
}
