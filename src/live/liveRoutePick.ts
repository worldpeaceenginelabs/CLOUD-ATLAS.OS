// The route of a ride is chosen in steps: the pickup (where the rider stands), the drop, the preview. Pure rules,
// no Svelte and no globe: Location.svelte and HexMenu.svelte only show them and pass the events on.

import { airDistance } from './liveView';

type Point = { latitude: number; longitude: number };

/** A pickup may be this far (in meters) from where the rider is. */
export const PICKUP_MAX_SHIFT_M = 50;

export const PICKUP_TOO_FAR = `Pickup must be within ${PICKUP_MAX_SHIFT_M} m of you.`;

/** The one check: whether `pickup` lies within reach of the rider's live position. */
export function pickupAllowed(live: Point, pickup: Point): boolean {
  return airDistance(live, pickup) <= PICKUP_MAX_SHIFT_M;
}

/**
 * Where the route dialog stands. `pickup`: placing the pickup. `picking`: choosing the drop. `previewing`: the whole
 * route is shown. `locating` and `error` come before and instead of these.
 */
export type RouteStep = 'locating' | 'pickup' | 'picking' | 'previewing' | 'error';

export type RouteEvent = 'pickupUsed' | 'dropUsed' | 'movePickup' | 'moveDrop' | 'back';

/**
 * `hasDrop`: a drop is chosen. `fromPreview`: the pickup or the drop is being moved from the preview, so there is one to go back to.
 * `back` (Cancel, and the close button): one step back; where there is none, the step stays and the dialog closes.
 */
export type RouteContext = { hasDrop: boolean; fromPreview: boolean };

export function nextRouteStep(step: RouteStep, event: RouteEvent, { hasDrop, fromPreview }: RouteContext): RouteStep {
  switch (event) {
    case 'movePickup':
      return 'pickup';
    case 'pickupUsed':
      return step === 'pickup' ? (hasDrop ? 'previewing' : 'picking') : step;
    case 'dropUsed':
      return step === 'picking' ? 'previewing' : step;
    case 'moveDrop':
      return step === 'previewing' ? 'picking' : step;
    case 'back':
      if (step === 'pickup') return fromPreview ? 'previewing' : step;
      if (step === 'picking') return fromPreview ? 'previewing' : 'pickup';
      return step;
  }
}

/** What a tap on the Location hex does in LIVE: `retry`: no position, look again; `none`: a driver has nothing to pick. */
export function canOpenLocation(livePosition: boolean, positionOk: boolean, deviceSource: boolean): 'open' | 'retry' | 'none' {
  if (!livePosition) return 'open';
  if (!positionOk) return 'retry';
  return deviceSource ? 'none' : 'open';
}
