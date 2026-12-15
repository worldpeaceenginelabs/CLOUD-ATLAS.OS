// What LIVE adds to choosing a route: the pickup may only be this far from where the rider is. The steps of the
// dialog and everything else about the route are in hexmenu/Location.ts.

import { airDistance, type PickupRule } from '../hexmenu/Location';

type Point = { latitude: number; longitude: number };

/** A pickup may be this far (in meters) from where the rider is. */
export const PICKUP_MAX_SHIFT_M = 50;

export const PICKUP_TOO_FAR = `Pickup must be within ${PICKUP_MAX_SHIFT_M} m of you.`;

/** The one check: whether `pickup` lies within reach of the rider's live position. */
export function pickupAllowed(live: Point, pickup: Point): boolean {
  return airDistance(live, pickup) <= PICKUP_MAX_SHIFT_M;
}

/** The pickup as the route dialog handles it in LIVE. */
export const LIVE_PICKUP: PickupRule = {
  radius: PICKUP_MAX_SHIFT_M,
  question: 'Is this where you are standing? Check the pickup marker on the map.',
  tooFar: PICKUP_TOO_FAR,
  allowed: pickupAllowed
};
