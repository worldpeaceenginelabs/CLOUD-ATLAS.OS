/**
 * Keeps the screen on while a LIVE ride runs.
 *
 * A phone that locks its screen pauses the page: timers stop, the position
 * is no longer read, the relay connections drop. The Screen Wake Lock API
 * prevents that. The browser releases the lock whenever the page is hidden,
 * so it is requested again when the page is visible once more, as long as
 * the ride goes on. Where the API does not exist nothing happens.
 */

interface WakeLockSentinelLike {
  release(): Promise<void>;
  addEventListener(type: 'release', listener: () => void): void;
}

interface WakeLockApi {
  request(type: 'screen'): Promise<WakeLockSentinelLike>;
}

export interface LiveWakeLock {
  /** The ride runs (or stops running): the lock is held (or let go). Safe to call with the same value again. */
  hold(on: boolean): void;
  /** Lets go and stops listening. */
  dispose(): void;
}

export function createLiveWakeLock(
  api: WakeLockApi | undefined = typeof navigator !== 'undefined' ? (navigator as unknown as { wakeLock?: WakeLockApi }).wakeLock : undefined,
  doc: Pick<Document, 'addEventListener' | 'removeEventListener' | 'visibilityState'> | undefined = typeof document !== 'undefined' ? document : undefined,
): LiveWakeLock {
  let wanted = false;
  let sentinel: WakeLockSentinelLike | null = null;
  let requesting = false;

  async function acquire(): Promise<void> {
    if (!api || !wanted || sentinel || requesting) return;
    if (doc && doc.visibilityState !== 'visible') return;

    requesting = true;
    try {
      const lock = await api.request('screen');

      // The ride ended while the request was on its way.
      if (!wanted) {
        void lock.release().catch(() => {});
        return;
      }

      sentinel = lock;
      lock.addEventListener('release', () => {
        if (sentinel === lock) sentinel = null;
      });
    } catch {
      // Refused (battery saver, no permission): the ride works without it.
    } finally {
      requesting = false;
    }
  }

  function onVisibility(): void {
    if (doc?.visibilityState === 'visible') void acquire();
  }

  doc?.addEventListener('visibilitychange', onVisibility);

  return {
    hold(on) {
      wanted = on;

      if (on) {
        void acquire();
        return;
      }

      const lock = sentinel;
      sentinel = null;
      void lock?.release().catch(() => {});
    },
    dispose() {
      wanted = false;
      doc?.removeEventListener('visibilitychange', onVisibility);
      const lock = sentinel;
      sentinel = null;
      void lock?.release().catch(() => {});
    },
  };
}
