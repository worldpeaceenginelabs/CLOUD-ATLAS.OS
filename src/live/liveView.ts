// What the LIVE overlay shows, decided in one pure function.
//
// liveView(record, start) → the texts, details and buttons of the current screen.
//
// LiveOverlay.svelte only draws what this returns; it decides nothing. So
// every screen can be tested without an interface, and a new state of the
// session is a new branch here and nowhere else.
//
// liveMap(record, selection, now) does the same for the map: the route and the
// rings of the other side.

import { DOMAINS, RIDE_VEHICLES, detailsFor, type ModelConfig, type LocationValue } from '../hexmenu/domains';
import { isPrice, priceLabel } from './livePrices';
import { airDistance, distanceLabel, type Circle } from '../hexmenu/Location';
import type { LiveRecord, LiveStart } from '../orchestrator/appStore';
import { LIVE_PARTNER_STALE_SECS } from './liveTimings';
import { LIVE_PILLS } from '../orchestrator/SharedValidationRules';

export type LiveButtonId = 'accept' | 'reject' | 'cancel' | 'done' | 'abort' | 'finish' | 'again' | 'block';

export interface LiveButton {
  id: LiveButtonId;
  label: string;
  style: 'primary' | 'danger';
}

export interface LiveView {
  /** Shown in the header. */
  title: string;
  /** The first line under the header. */
  keepOpen: string | null;
  message: string | null;
  /** A dot with a line of text: what is going on. The dot pulses, except with 'error' (why nothing started). */
  indicator: { tone: 'rider' | 'driver' | 'busy' | 'error'; text: string } | null;
  /** Buttons that open the maps app with the way there (driver only). */
  navigate: { label: string; url: string }[];
  /** Labelled lines ("Carrying: …"). */
  details: { label: string; value: string }[];
  /** Why the session is where it is, when that is worth telling. */
  notice: string | null;
  /** While a match stands: what the other side said, and the quick replies. `mark`: how far the own reply has got. */
  share: {
    partnerPill: string | null;
    pills: { id: string; label: string; mark: string | null }[];
  } | null;
  /** One line: the straight-line distances ("Pickup 800 m · Ride 5 km"); in a match also the age of the other side's position. */
  summary: string | null;
  /** While a match stands: the message for "Share Ride" and copy, and the sentence that says what it holds. */
  shareRide: string | null;
  /**
   * The safety card behind the shield while a match stands. `check`: the rider's look at the
   * vehicle; `photo`: the line above "Share Ride".
   */
  safety: { check: string | null; photo: string } | null;
  buttons: LiveButton[];
  /** What is asked before `abort`, `finish` or `block` is carried out. `plate`: shown large, `color` under it. */
  confirm: Partial<Record<'abort' | 'finish' | 'block', { title: string; plate: string | null; color?: string }>> | null;
}

const CANCEL = (label: string): LiveButton => ({ id: 'cancel', label, style: 'danger' });
const AGAIN = (label: string): LiveButton => ({ id: 'again', label, style: 'primary' });
const DONE: LiveButton = { id: 'done', label: 'Close', style: 'primary' };
const BLOCK: LiveButton = { id: 'block', label: 'Block', style: 'danger' };

function findModel(modelId: string): ModelConfig | null {
  for (const domain of DOMAINS) {
    const found = domain.models.find((m) => m.id === modelId);
    if (found) return found;
  }
  return null;
}

/** "Motorbike" or "Car": the vehicle a request names. */
const vehicleLabel = (content: Record<string, any> | undefined): string | null =>
  RIDE_VEHICLES.find((v) => v.id === content?.vehicle)?.name ?? null;

/** The price the rider has named, as a line of the ride; none for a ride that is not paid in money. */
function priceLines(content: Record<string, any> | undefined): LiveView['details'] {
  return isPrice(content?.price) ? [{ label: 'Price', value: priceLabel(content.price, String(content.currency)) }] : [];
}

/** What a rider is told when drivers have declined his search. */
function declinedLine(record: LiveRecord): string | null {
  const count = record.declines;
  if (!count) return null;
  const told = `${count === 1 ? '1 driver has' : `${count} drivers have`} declined your request.`;
  return isPrice(record.content?.price) ? `${told} To raise your price, tap Cancel Request and change it in Details.` : told;
}

const pointOf = (p: { lat: number; lon: number }): Point => ({ latitude: p.lat, longitude: p.lon });

/** "Pickup 800 m · Ride 5 km": each part only if there is a distance for it. */
function distancesLine(pickup: number | null, ride: number | null): string | null {
  const parts = [
    pickup === null ? null : `Pickup ${distanceLabel(pickup)}`,
    ride === null ? null : `Ride ${distanceLabel(ride)}`,
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : null;
}

function asRoute(location: unknown) {
  const loc = location as LocationValue | null | undefined;
  return loc && loc.geometry === 'route' ? loc : null;
}

function categoryLabel(record: LiveRecord, categoryId: unknown): string | null {
  const model = findModel(record.model);
  // A rider's request always follows the 'search' schema, also when a driver reads it as an offer.
  const schema = model ? detailsFor(model, 'search') : null;
  if (typeof categoryId !== 'string' || !schema?.category) return null;
  return schema.category.options.find((o) => o.id === categoryId)?.name ?? categoryId;
}

const NOTICES: Record<string, string> = {
  handshake_failed: 'The match did not work out. We keep searching.',
  driver_withdrew: 'The driver withdrew. We keep searching.',
  request_withdrawn: 'The rider withdrew the request.',
  request_unavailable: 'The request is no longer available.',
  not_selected: 'The rider did not take your offer.',
};

const EMPTY: LiveView = { title: '', keepOpen: null, message: null, indicator: null, navigate: [], details: [], summary: null, shareRide: null, notice: null, share: null, safety: null, buttons: [], confirm: null };

const safetyCard = (role: LiveRecord['role']): NonNullable<LiveView['safety']> => {
  const rider = role === 'requester';
  return {
    check: rider ? 'Tap Check Vehicle. Plate and color must match.' : null,
    photo: `You may kindly ask to take a photo of your ${rider ? 'driver' : 'rider'} and send it along. Your live position is not shared.`,
  };
};

const PILL_LABELS: Record<string, string> = {
  on_my_way: 'On my way',
  stuck_in_traffic: 'Stuck in traffic',
  almost_there: 'Almost there',
  i_am_here: "I'm here",
  waiting_here: 'Waiting here',
  be_there_shortly: 'Be there shortly',
  different_spot: "I'm at a different spot",
};

const PILL_MARKS = { sending: '…', sent: '✓', arrived: '✓✓' } as const;

/** "40 s ago" from the validated time; nothing while that is not known yet. */
function ago(now: number, at: number): string {
  if (!(now > 0)) return '';
  const secs = Math.max(0, now - at);
  return secs < 60 ? ` · ${secs} s ago` : ` · ${Math.floor(secs / 60)} min ago`;
}

function shareView(record: LiveRecord, now: number): LiveView['share'] {
  const share = record.share;
  if (!share) return null;
  const own = record.status === 'matched' ? share.pill : null;

  return {
    partnerPill: share.partnerPill ? `“${PILL_LABELS[share.partnerPill.id] ?? share.partnerPill.id}”${ago(now, share.partnerPill.at)}` : null,
    pills:
      record.status !== 'matched'
        ? []
        : LIVE_PILLS[record.role === 'requester' ? 'requester' : 'provider'].map((id) => ({
            id,
            label: PILL_LABELS[id],
            mark: own?.id === id ? PILL_MARKS[own.status] : null,
          })),
  };
}

/** How old the other side's position is; the position itself is on the map. */
function seen(record: LiveRecord, now: number): string | null {
  if (!record.share) return null;
  const p = record.share.partner;
  if (!p) return 'no position yet';
  const age = ago(now, p.at).replace(' · ', '');
  return age ? `seen ${age}` : null;
}

/**
 * A pin at exactly this point in Google Maps; the route is one tap there.
 * Asking for directions right away lets Maps put a nearby place instead.
 */
function mapsUrl(lat: number, lon: number): string {
  return `https://www.google.com/maps/search/?api=1&query=${lat}%2C${lon}`;
}

/** The message of "Share Ride": the state at the moment of sharing, no live position. */
function shareRideOf(
  route: { from: Point; to: Point },
  vehicle: { plate: string; color: string },
  now: number,
): string {
  return [
    'My ride',
    ...(vehicle.color ? [`Color: ${vehicle.color}`] : []),
    `Plate: ${vehicle.plate}`,
    // The validated time, in UTC: the same on every device, whatever its settings.
    ...(now > 0 ? [`Time: ${new Date(now * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`] : []),
    `PICKUP: ${mapsUrl(route.from.latitude, route.from.longitude)}`,
    `DROP: ${mapsUrl(route.to.latitude, route.to.longitude)}`,
  ].join('\n');
}

/** What a person can do while a match stands. Neither button does anything to the other side before it is confirmed. */
function matchedControls(record: LiveRecord): Pick<LiveView, 'buttons' | 'confirm'> {
  // Only the rider completes the ride, and only once there is a plate to compare.
  const vehicle = record.role === 'requester' ? record.share?.partnerVehicle : undefined;
  return {
    buttons: [
      ...(vehicle ? [{ id: 'finish', label: 'Check Vehicle', style: 'primary' } as const] : []),
      { id: 'abort', label: 'Cancel', style: 'danger' },
    ],
    confirm: {
      abort: { title: 'Cancel the ride?', plate: null },
      ...(vehicle ? { finish: { title: 'Does the vehicle match?', plate: vehicle.plate, color: vehicle.color } } : {}),
    },
  };
}

const joined = (...parts: (string | null)[]): string | null => parts.filter(Boolean).join(' · ') || null;

/** The match as a screen: used while it stands and, frozen, after it is over. */
function matchView(record: LiveRecord, now: number): LiveView {
  if (record.role === 'requester') {
    const own = asRoute(record.content?.location);
    const share = record.share;
    const vehicle = share?.partnerVehicle;
    const pickup = share?.partner && own ? airDistance(pointOf(share.partner), own.from) : null;
    return {
      ...EMPTY,
      title: 'Driver on the way',
      details: priceLines(record.content),
      summary: joined(distancesLine(pickup, own ? airDistance(own.from, own.to) : null), seen(record, now)),
      shareRide: own && vehicle ? shareRideOf(own, vehicle, now) : null,
      share: shareView(record, now),
      safety: safetyCard(record.role),
    };
  }

  const offered = asRoute(record.offer?.content?.location);
  // The pickup is the point the rider confirmed, wherever he is standing now.
  // The driver's last sent position; before the first one, where the ride started.
  const driverAt = record.share?.own ? pointOf(record.share.own) : record.location;
  return {
    ...EMPTY,
    title: 'Rider waiting',
    details: priceLines(record.offer?.content),
    summary: joined(
      offered ? distancesLine(driverAt ? airDistance(driverAt, offered.from) : null, airDistance(offered.from, offered.to)) : null,
      seen(record, now),
    ),
    navigate: offered
      ? [
          { label: 'Pickup', url: mapsUrl(offered.from.latitude, offered.from.longitude) },
          { label: 'Drop', url: mapsUrl(offered.to.latitude, offered.to.longitude) },
        ]
      : [],
    shareRide: offered && record.vehicle ? shareRideOf(offered, record.vehicle, now) : null,
    share: shareView(record, now),
    safety: safetyCard(record.role),
  };
}

/**
 * The match is over: the same screen without anything new, with how it ended. After a completed match the driver
 * keeps the way to Pickup and Drop. Only a driver can offer again from here.
 */
function endedView(record: LiveRecord): LiveView {
  const rider = record.role === 'requester';
  const other = rider ? 'driver' : 'rider';
  const cancelled = record.endReason === 'partner_aborted' || record.endReason === 'self_aborted';
  const message =
    record.endReason === 'partner_aborted'
      ? `The ${other} cancelled the ride.`
      : record.endReason === 'self_aborted'
        ? 'You cancelled the ride.'
        : 'Have a good ride.';

  // Whoever did not show up, or cancelled, can be blocked; a completed ride offers no such thing.
  const canBlock = cancelled && !!record.peerPubkey && !record.partnerBlocked;

  // now = 0: no "40 s ago" that would go on counting.
  const match = matchView(record, 0);
  return {
    ...match,
    title: cancelled ? 'Ride cancelled' : 'Ride Matching Ended',
    message,
    summary: null,
    navigate: cancelled ? [] : match.navigate,
    safety: null,
    notice: record.partnerBlocked ? `This ${other} is blocked for 90 days.` : null,
    buttons: [...(canBlock ? [BLOCK] : []), ...(rider ? [DONE] : [AGAIN('Offer Again'), DONE])],
    confirm: canBlock ? { block: { title: `Block this ${other} for 90 days?`, plate: null } } : null,
  };
}

function expiredView(record: LiveRecord, title: string, nobody: string, again: string): LiveView {
  return { ...EMPTY, title, message: nobody, buttons: [AGAIN(again), DONE] };
}

const noticeOf = (record: LiveRecord): string | null => (record.notice ? (NOTICES[record.notice] ?? null) : null);

const startLine = (start: LiveStart): LiveView['indicator'] => ({ tone: start.busy ? 'busy' : 'error', text: start.text });

/** A ride from the menu that has no record yet. */
function startView(start: LiveStart): LiveView {
  const rider = start.role === 'requester';
  return {
    ...EMPTY,
    title: rider ? 'Waiting for Driver' : 'Offering Rides',
    indicator: startLine(start),
    buttons: start.busy
      ? [CANCEL(rider ? 'Cancel Request' : 'Stop Offering')]
      : [AGAIN(rider ? 'Search Again' : 'Offer Again'), DONE],
  };
}

/**
 * The screen for this record and the new ride that is asked for (`start`), or null if there is nothing to show.
 * `offline`: no relay is connected.
 */
export function liveView(record: LiveRecord | null, now = 0, start: LiveStart | null = null, offline = false): LiveView | null {
  if (!record) return start ? startView(start) : null;

  const view = viewOf(record, now);
  if (!view) return view;
  // "Offer Again" / "Search Again": the ride that is over stays on screen, with one line more.
  if (start) return { ...view, indicator: startLine(start) };

  const searching = record.status === 'searching' || record.status === 'confirming';
  if (!searching && record.status !== 'matched') return view;

  // The driver's position is what the search and the rider's map live from.
  const keepOpen = searching
    ? 'Keep the app open until the match is made.'
    : record.role === 'provider'
      ? 'Keep the app open to share your position.'
      : null;
  const lost = offline || record.unsent;
  return { ...view, keepOpen, indicator: lost ? { tone: 'busy', text: 'Connection lost. Trying again…' } : view.indicator };
}

function viewOf(record: LiveRecord, now: number): LiveView | null {
  if (record.role === 'requester') {
    const own = asRoute(record.content?.location);

    switch (record.status) {
      case 'searching':
        return {
          ...EMPTY,
          title: 'Waiting for Driver',
          indicator: { tone: 'rider', text: 'Looking for a driver nearby…' },
          summary: own ? distancesLine(null, airDistance(own.from, own.to)) : null,
          details: priceLines(record.content),
          notice: joined(noticeOf(record), declinedLine(record)),
          buttons: [CANCEL('Cancel Request')],
        };
      case 'confirming':
        return {
          ...EMPTY,
          title: 'Waiting for Driver',
          indicator: { tone: 'busy', text: 'Confirming the match…' },
          details: priceLines(record.content),
          buttons: [CANCEL('Cancel Request')],
        };
      case 'matched':
        return { ...matchView(record, now), ...matchedControls(record) };
      case 'ended':
        return endedView(record);
      case 'expired':
        return expiredView(record, 'No Driver Found', 'No one nearby accepted your ride.', 'Search Again');
      default:
        return null;
    }
  }

  const offered = asRoute(record.offer?.content?.location);
  const carrying = categoryLabel(record, record.offer?.content?.categoryId);

  switch (record.status) {
    case 'searching': {
      if (!record.offer) {
        return {
          ...EMPTY,
          title: 'Offering Rides',
          indicator: { tone: 'driver', text: 'Listening for riders in your area…' },
          notice: noticeOf(record),
          buttons: [CANCEL('Stop Offering')],
        };
      }

      const details: LiveView['details'] = [];
      if (carrying) details.push({ label: 'Carrying', value: carrying });
      const wanted = vehicleLabel(record.offer.content);
      if (wanted) details.push({ label: 'Vehicle', value: wanted });
      details.push(...priceLines(record.offer.content));

      return {
        ...EMPTY,
        title: 'New Ride Request',
        notice: noticeOf(record),
        summary: offered
          ? distancesLine(record.location ? airDistance(record.location, offered.from) : null, airDistance(offered.from, offered.to))
          : null,
        details,
        buttons: [
          { id: 'reject', label: 'Decline', style: 'danger' },
          { id: 'accept', label: 'Accept', style: 'primary' },
        ],
      };
    }

    case 'confirming':
      return {
        ...EMPTY,
        title: 'Offering Rides',
        indicator: { tone: 'busy', text: 'Confirming with rider…' },
        details: priceLines(record.offer?.content),
        buttons: [CANCEL('Stop Offering')],
      };

    case 'matched':
      return { ...matchView(record, now), ...matchedControls(record) };

    case 'ended':
      return endedView(record);

    case 'expired':
      return expiredView(record, 'No Riders Found', 'No riders nearby right now.', 'Offer Again');

    default:
      return null;
  }
}

// ─── the map ──────────────────────────────────────────────────────────

type Point = { latitude: number; longitude: number };

export interface LiveMapRoute {
  /** The camera centres on a route when this changes: a new destination (rider) or a new request (driver). */
  key: string;
  from: Point;
  /** Not chosen yet: the pickup alone. */
  to: Point | null;
  circle: Circle | null;
  /** The route is still being chosen: it is drawn, but the camera stays where the dialog put it. */
  draft: boolean;
}

/** The route as the menu has it: the one chosen, or the draft of the dialog. */
export interface MenuRoute {
  from: Point;
  to: Point | null;
  circle?: Circle | null;
  draft?: boolean;
}

export interface LiveMapRings {
  longitude: number;
  latitude: number;
  label: 'RIDER' | 'DRIVER';
  /** The position is old: drawn faded. */
  stale: boolean;
}

export interface LiveMap {
  route: LiveMapRoute | null;
  /** The rings of the other side: for a driver the rider, for a rider the driver; once they are matched. */
  partner: LiveMapRings | null;
}

/**
 * What the map shows of a ride. The route starts at the pickup the rider confirmed.
 * `selection`: the route chosen in the menu.
 */
export function liveMap(
  record: LiveRecord | null,
  selection: MenuRoute | null,
  now: number
): LiveMap {
  const driver = record?.role === 'provider';
  // Without a ride on screen it is what the rider has chosen in the menu.
  const chosen = !record || record.status === 'cancelled';
  const planned: MenuRoute | null = chosen ? selection : asRoute(driver ? record.offer?.content?.location : record.content?.location);
  const routeOf = (key: string, r: MenuRoute): LiveMapRoute => ({ key, from: r.from, to: r.to, circle: r.circle ?? null, draft: r.draft ?? false });
  const share = !chosen && (record.status === 'matched' || record.status === 'ended') ? record.share : null;

  const other = share?.partner ?? null;
  const stale = !!other && record?.status === 'matched' && now > 0 && now - other.at > LIVE_PARTNER_STALE_SECS;
  const at = (p: { lat: number; lon: number }) => ({ latitude: p.lat, longitude: p.lon });
  const rings = (p: Point, label: LiveMapRings['label'], old: boolean): LiveMapRings => ({
    latitude: p.latitude,
    longitude: p.longitude,
    label,
    stale: old,
  });

  if (!driver) {
    const partner = other ? rings(at(other), 'DRIVER', stale) : null;
    return { route: planned && routeOf(planned.to ? `${planned.to.latitude},${planned.to.longitude}` : '', planned), partner };
  }

  if (!planned) return { route: null, partner: null };
  return {
    route: routeOf(record!.offer!.requestId, planned),
    partner: other ? rings(at(other), 'RIDER', stale) : null,
  };
}
