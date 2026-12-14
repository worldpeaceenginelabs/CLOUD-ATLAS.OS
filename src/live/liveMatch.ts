// LIVE matching: the entry point of the two pure machines.
//
// stepLive(state, input, now) → { state, actions }
//
// A rider and a driver follow different rules, so each has a machine of its
// own (liveRider.ts, liveDriver.ts); what they share is in liveCore.ts. This
// file starts a session and hands every input to the machine of the role.
//
// No timers, no relay, no clock, no randomness in here: liveRuntime.ts
// feeds every happening in (with the current time `now`, unix seconds) and
// carries out the returned actions in order.
//
import type { LocationValue } from '../hexmenu/domains';
import { encode } from '../orchestrator/geohash';
import {
  LIVE_G6_PRECISION,
  LIVE_EXPAND_EMPTY_INTERVAL_SECS,
  anypayOf,
  categoriesOf,
  vehiclesOf,
  type DriverState,
  type LiveInput,
  type LiveState,
  type LiveStep,
  type RiderState,
} from './liveCore';
import { stepRider } from './liveRider';
import { stepDriver } from './liveDriver';

export * from './liveCore';

function isCoordinate(v: unknown): v is { latitude: number; longitude: number } {
  return !!v && typeof (v as any).latitude === 'number' && typeof (v as any).longitude === 'number';
}

function startCoordinate(
  location: LocationValue | null | undefined,
): { latitude: number; longitude: number } | null {
  if (!location) return null;
  if (location.geometry === 'point') return location.point;
  if (location.geometry === 'route') return location.from;
  return null;
}

export function initLive(args: {
  role: 'requester' | 'provider';
  model: string;
  content: Record<string, any>;
  ownPubkey: string;
  dTag: string;
  /** Four random digits (the driver's are used). */
  matchCode: string;
}): { error: string } | LiveStep {
  const raw = args.content.location as LocationValue | undefined;

  // A route is one unit: the geohash comes from `from` alone, but a
  // missing drop-off must never be published or offered to a driver.
  if (raw?.geometry === 'route' && (!isCoordinate(raw.from) || !isCoordinate(raw.to))) {
    return { error: 'LIVE ride requests require a complete pickup and drop-off.' };
  }

  const location = startCoordinate(raw);
  if (!location) return { error: 'LIVE requires a location.' };
  if (categoriesOf(args.content).length === 0) return { error: 'LIVE requires a category.' };
  if (vehiclesOf(args.content).length === 0) return { error: 'LIVE requires a vehicle.' };
  if (anypayOf(args.content).length === 0) return { error: 'LIVE requires an AnyPay method.' };

  const base = {
    ownPubkey: args.ownPubkey,
    model: args.model,
    dTag: args.dTag,
    claimNo: 0,
    content: args.content,
    location,
    geohash: encode(location.latitude, location.longitude, LIVE_G6_PRECISION),
    expandLevel: 0 as const,
    expandEverySecs: LIVE_EXPAND_EMPTY_INTERVAL_SECS,
    expiresAt: 0,
    status: 'searching' as const,
    seen: [],
    newest: {},
    declined: [],
    notice: null,
    endReason: null,
    share: null,
    oldCells: [],
    deadlines: {},
  };

  const state: LiveState =
    args.role === 'requester'
      ? ({ ...base, role: 'requester', attempt: null } satisfies RiderState)
      : ({ ...base, role: 'provider', matchCode: args.matchCode, candidateQueue: [], currentOffer: null } satisfies DriverState);

  return { state, actions: [{ type: 'syncStore' }, { type: 'publishClaim', purpose: 'start' }] };
}

/** `now` is null only for the inputs liveRuntime takes without a validated time; none of them sets a deadline with it. */
export function stepLive(state: LiveState, input: LiveInput, now: number | null): LiveStep {
  return state.role === 'requester' ? stepRider(state, input, now) : stepDriver(state, input, now);
}
