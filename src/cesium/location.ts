import { writable, get, type Readable } from 'svelte/store';

/**
 * Thin wrapper around the browser Geolocation API.
 *
 * `devicePosition` below is the one place that reads the GPS: everything that
 * needs the person's position (menu, location dialog, LIVE start and renewal,
 * the position shared during a ride, the "My location" dot) reads it from there.
 *
 * No Cesium dependency here on purpose: "where is the user" is a browser
 * concern, not a globe concern. Cesium.svelte is what connects the two
 * (e.g. by flying the camera to the returned coordinates).
 */

export type PermissionState = 'granted' | 'denied' | 'prompt' | 'unsupported';

export function isGeolocationSupported(): boolean {
  return typeof navigator !== 'undefined' && 'geolocation' in navigator;
}

/**
 * Turn a raw GeolocationPositionError into a message a user can act on.
 * Ported from a battle-tested implementation — in particular the
 * iOS-specific PERMISSION_DENIED wording, since "enable it in Settings"
 * means something different there than "check your browser settings".
 */
export function describeGeolocationError(error: GeolocationPositionError): string {
  if (error.code === error.PERMISSION_DENIED) {
    const isIOS = typeof navigator !== 'undefined' && /iPad|iPhone|iPod/.test(navigator.userAgent);
    return isIOS
      ? 'Location access was denied. Please enable it in Settings → Privacy & Security → Location Services → Safari.'
      : 'Location access was denied. Please allow location access in your browser settings.';
  }
  if (error.code === error.POSITION_UNAVAILABLE) {
    return 'Your position could not be determined.';
  }
  if (error.code === error.TIMEOUT) {
    return 'Determining your location took too long. Please try again.';
  }
  return error.message || 'Unable to determine your location.';
}

/** Check current permission state without triggering a browser prompt, where supported. */
export async function checkPermission(): Promise<PermissionState> {
  if (typeof navigator === 'undefined' || !('permissions' in navigator)) {
    return 'unsupported';
  }
  try {
    const status = await navigator.permissions.query({
      name: 'geolocation' as PermissionName
    });
    return status.state as PermissionState;
  } catch {
    return 'unsupported';
  }
}

/*
 * The device position is a watch (watchPosition), not a one-off read: a watch
 * keeps the location provider warm, delivers the first real fix reliably and
 * keeps the last fix up to date while it runs. It runs only while somebody
 * holds it (retain) and stops when the last one lets go. A watch without a
 * timeout fails only for real reasons (not allowed, no position possible), so
 * "error" means the GPS is out, not "no fix yet".
 */
export interface PositionFix {
  lat: number;
  lon: number;
}

export interface PositionState {
  /** locating: no fix yet. ok: `fix` is the latest position. error: the GPS is out, see `error`. */
  status: 'locating' | 'ok' | 'error';
  fix: PositionFix | null;
  error: string | null;
}

const IDLE: PositionState = { status: 'locating', fix: null, error: null };

const state = writable<PositionState>(IDLE);
let holders = 0;
let watchId: number | null = null;

function begin(): void {
  if (!isGeolocationSupported()) {
    state.set({ status: 'error', fix: null, error: 'Geolocation is not supported in this environment.' });
    return;
  }
  state.set(IDLE);
  watchId = navigator.geolocation.watchPosition(
    (p) => state.set({ status: 'ok', fix: { lat: p.coords.latitude, lon: p.coords.longitude }, error: null }),
    (e) => {
      // No timeout is asked for; one that comes anyway is "no fix yet", not an outage.
      if (e.code === e.TIMEOUT) return;
      state.set({ status: 'error', fix: null, error: describeGeolocationError(e) });
    },
    { enableHighAccuracy: true },
  );
}

function end(): void {
  if (watchId !== null) navigator.geolocation.clearWatch(watchId);
  watchId = null;
  state.set(IDLE);
}

export const devicePosition = {
  /** The state, as a store: `$devicePosition` in a component. */
  subscribe: ((run, invalidate) => state.subscribe(run, invalidate)) as Readable<PositionState>['subscribe'],

  /** Starts watching, or keeps the watch going. Call the result when the position is no longer needed. */
  retain(): () => void {
    let released = false;
    if (++holders === 1) begin();
    return () => {
      if (released) return;
      released = true;
      if (--holders === 0) end();
    };
  },

  /** The latest position, or null while there is none (not yet, or the GPS is out). */
  latest(): PositionFix | null {
    return get(state).fix;
  },

  /** After an outage: watches afresh. */
  retry(): void {
    if (holders === 0 || get(state).status !== 'error') return;
    if (watchId !== null) navigator.geolocation.clearWatch(watchId);
    watchId = null;
    begin();
  },

  /** Resolves with the first position, or rejects when the GPS is out. The watch must be held meanwhile. */
  waitForFix(): Promise<PositionFix> {
    return new Promise((resolve, reject) => {
      let done = false;
      const stop = state.subscribe((s) => {
        if (done || s.status === 'locating') return;
        done = true;
        queueMicrotask(() => stop());
        if (s.fix) resolve(s.fix);
        else reject(new Error(s.error ?? 'Unable to determine your location.'));
      });
    });
  },
};
