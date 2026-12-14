// What the LIVE overlay shows, decided in one pure function.
//
// liveView(record, start) → the texts, details and buttons of the current screen.
//
// LiveOverlay.svelte only draws what this returns; it decides nothing. So
// every screen can be tested without an interface, and a new state of the
// session is a new branch here and nowhere else.
//
// liveMap(record, selection, fix, now) does the same for the map: the route and
// the two markers that cesium/LiveLayer.svelte draws.

import { DOMAINS, RIDE_VEHICLES, detailsFor, type ModelConfig, type LocationValue } from '../hexmenu/domains';
import type { LiveRecord, LiveStart } from '../orchestrator/appStore';
import { vehiclesOf } from './liveCore';
import { LIVE_PARTNER_STALE_SECS } from './liveTimings';
import { LIVE_PILLS } from '../orchestrator/SharedValidationRules';

export type LiveButtonId = 'accept' | 'reject' | 'cancel' | 'done' | 'abort' | 'finish' | 'again' | 'block';

export interface LiveButton {
  id: LiveButtonId;
  label: string;
  style: 'primary' | 'danger';
}

export interface LiveView {
  title: string | null;
  message: string | null;
  /** A dot with a line of text: what is going on. The dot pulses, except with 'error' (why nothing started). */
  indicator: { tone: 'rider' | 'driver' | 'busy' | 'error'; text: string } | null;
  /** One grey line, for example the route while searching. */
  hint: string | null;
  /** One line under the title while a match stands: what is carried and how fresh the other side's position is. */
  info: string | null;
  /** Buttons that open the maps app with the way there (driver only). */
  navigate: { label: string; url: string }[];
  /** Labelled lines ("Carrying: …"). */
  details: { label: string; value: string }[];
  /** The ride request a driver decides on; its buttons sit inside the card. */
  card: { title: string } | null;
  /** Why the session is where it is, when that is worth telling. */
  notice: string | null;
  /** A standing reminder while the match is not yet made. */
  reminder: string | null;
  /** While a match stands: what the other side said, and the quick replies. `mark`: how far the own reply has got. */
  share: {
    partnerPill: string | null;
    pills: { id: string; label: string; mark: string | null }[];
  } | null;
  /** The safety notes shown while a match stands. */
  safety: boolean;
  buttons: LiveButton[];
  /** What is asked before `abort`, `finish` or `block` is carried out. `code`: shown large. */
  confirm: Partial<Record<'abort' | 'finish' | 'block', { title: string; code: string | null }>> | null;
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

/** "Motorbike" or "Car" or "Motorbike, Car": the vehicles a request or offer names. */
function vehiclesLabel(content: Record<string, any> | undefined): string | null {
  const ids = content?.vehicleIds;
  if (!Array.isArray(ids)) return null;
  const names = ids.map((id) => RIDE_VEHICLES.find((v) => v.id === id)?.name).filter(Boolean);
  return names.length ? names.join(', ') : null;
}

function asRoute(location: unknown) {
  const loc = location as LocationValue | null | undefined;
  return loc && loc.geometry === 'route' ? loc : null;
}

function fmt(coord: { latitude: number; longitude: number }): string {
  return `${coord.latitude.toFixed(5)}, ${coord.longitude.toFixed(5)}`;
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

const EMPTY: LiveView = { title: null, message: null, indicator: null, hint: null, info: null, navigate: [], details: [], card: null, notice: null, reminder: null, share: null, safety: false, buttons: [], confirm: null };

const SAFETY = true;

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

/** What a person can do while a match stands. Neither button does anything to the other side before it is confirmed. */
function matchedControls(record: LiveRecord): Pick<LiveView, 'buttons' | 'confirm'> {
  return {
    buttons: [
      { id: 'abort', label: 'Cancel', style: 'danger' },
      { id: 'finish', label: 'Match Code', style: 'primary' },
    ],
    confirm: {
      abort: { title: 'Cancel the ride?', code: null },
      finish: { title: 'Do both codes match?', code: record.matchCode },
    },
  };
}

/** The match as a screen: used while it stands and, frozen, after it is over. */
function matchView(record: LiveRecord, now: number): LiveView {
  if (record.role === 'requester') {
    return {
      ...EMPTY,
      title: 'Driver Accepted!',
      info: seen(record, now),
      share: shareView(record, now),
      safety: SAFETY,
    };
  }

  const offered = asRoute(record.offer?.content?.location);
  const carrying = categoryLabel(record, record.offer?.content?.categoryId);
  // Pickup leads to where the rider is now, which may not be where he asked from.
  const rider = record.share?.partner;
  const pickup = rider ? { latitude: rider.lat, longitude: rider.lon } : offered?.from;
  return {
    ...EMPTY,
    title: 'Rider Matched!',
    info: [carrying, seen(record, now)].filter(Boolean).join(' · ') || null,
    navigate: offered && pickup
      ? [
          { label: 'Pickup', url: mapsUrl(pickup.latitude, pickup.longitude) },
          { label: 'Drop', url: mapsUrl(offered.to.latitude, offered.to.longitude) },
        ]
      : [],
    share: shareView(record, now),
    safety: SAFETY,
  };
}

/** The ride is over: the same screen without anything new, with how it ended. Only a driver can offer again from here. */
function endedView(record: LiveRecord): LiveView {
  const rider = record.role === 'requester';
  const other = rider ? 'driver' : 'rider';
  const cancelled = record.endReason === 'partner_aborted' || record.endReason === 'self_aborted';
  const message =
    record.endReason === 'partner_aborted'
      ? `The ${other} cancelled the ride.`
      : record.endReason === 'self_aborted'
        ? 'You cancelled the ride.'
        : 'The ride is complete.';

  // Whoever did not show up, or cancelled, can be blocked; a completed ride offers no such thing.
  const canBlock = cancelled && !!record.peerPubkey && !record.partnerBlocked;

  return {
    // now = 0: no "40 s ago" that would go on counting.
    ...matchView(record, 0),
    title: cancelled ? 'Ride cancelled' : 'Ride ended',
    message,
    info: null,
    navigate: [],
    safety: false,
    notice: record.partnerBlocked ? `This ${other} is blocked for 90 days.` : null,
    buttons: [...(canBlock ? [BLOCK] : []), ...(rider ? [DONE] : [AGAIN('Offer Again'), DONE])],
    confirm: canBlock ? { block: { title: `Block this ${other} for 90 days?`, code: null } } : null,
  };
}

function expiredView(record: LiveRecord, title: string, nobody: string, again: string): LiveView {
  if (record.endReason === 'connection_lost') {
    return { ...EMPTY, title: 'Connection Lost', message: 'The search ended because the connection was lost.', buttons: [AGAIN(again), DONE] };
  }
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
  const reminder =
    record.role === 'provider'
      ? searching
        ? 'Keep the app open — your position is only shared while it is.'
        : 'Keep the app open to share your position.'
      : searching
        ? 'Keep the app open until the match is made.'
        : null;
  return { ...view, reminder, indicator: offline ? { tone: 'busy', text: 'Connecting…' } : view.indicator };
}

function viewOf(record: LiveRecord, now: number): LiveView | null {
  if (record.role === 'requester') {
    const own = asRoute(record.content?.location);
    const route = own ? { pickup: fmt(own.from), drop: fmt(own.to) } : null;

    switch (record.status) {
      case 'searching':
        return {
          ...EMPTY,
          title: 'Waiting for Driver',
          indicator: { tone: 'rider', text: 'Looking for a driver nearby…' },
          hint: route ? `${route.pickup} → ${route.drop}` : null,
          notice: noticeOf(record),
          buttons: [CANCEL('Cancel Request')],
        };
      case 'confirming':
        return {
          ...EMPTY,
          title: 'Waiting for Driver',
          indicator: { tone: 'busy', text: 'Confirming the match…' },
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
  const offeredRoute = offered ? { pickup: fmt(offered.from), drop: fmt(offered.to) } : null;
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
      const wanted = vehiclesLabel(record.offer.content);
      if (wanted) details.push({ label: 'Vehicle', value: wanted });
      if (offeredRoute) {
        details.push({ label: 'Pickup', value: offeredRoute.pickup }, { label: 'Drop', value: offeredRoute.drop });
      }

      return {
        ...EMPTY,
        card: { title: 'New Ride Request' },
        notice: noticeOf(record),
        details,
        buttons: [
          { id: 'reject', label: 'Decline', style: 'danger' },
          { id: 'accept', label: 'Accept', style: 'primary' },
        ],
      };
    }

    case 'confirming':
      return { ...EMPTY, title: 'Offering Rides', indicator: { tone: 'busy', text: 'Confirming with rider…' }, buttons: [CANCEL('Stop Offering')] };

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
  to: Point;
}

export interface LiveMapMarker {
  kind: 'car' | 'motorbike' | 'person';
  longitude: number;
  latitude: number;
  /** The position is old: drawn faded. */
  stale: boolean;
  /** The ride is over: a marker that is already drawn stays where it is. */
  frozen: boolean;
}

export interface LiveMap {
  route: LiveMapRoute | null;
  own: LiveMapMarker | null;
  partner: LiveMapMarker | null;
}

function mapRoute(record: LiveRecord | null, selection: { from: Point; to: Point } | null): LiveMapRoute | null {
  // Without a ride on screen it is what the rider has chosen in the menu.
  if (!record || record.status === 'cancelled') {
    return selection && { key: `${selection.to.latitude},${selection.to.longitude}`, from: selection.from, to: selection.to };
  }
  const driver = record.role === 'provider';
  const route = asRoute(driver ? record.offer?.content?.location : record.content?.location);
  if (!route) return null;
  const key = driver ? record.offer!.requestId : `${route.to.latitude},${route.to.longitude}`;
  return { key, from: route.from, to: route.to };
}

/**
 * What the map shows of a ride.
 * `selection`: the route chosen in the menu. `fix`: the position of this device.
 */
export function liveMap(
  record: LiveRecord | null,
  selection: { from: Point; to: Point } | null,
  fix: { lat: number; lon: number } | null,
  now: number
): LiveMap {
  const map: LiveMap = { route: mapRoute(record, selection), own: null, partner: null };
  if (!record) return map;

  const frozen = record.status === 'ended' && !!record.share;
  const running = record.status === 'searching' || record.status === 'confirming' || record.status === 'matched';
  if (!running && !frozen) return map;

  const driver = record.role === 'provider';
  const vehicle = (id: string | undefined) => id as 'car' | 'motorbike' | undefined;

  const ownKind = driver ? vehicle(vehiclesOf(record.content)[0]) : 'person';
  const sent = frozen ? record.share?.own : (fix ?? record.share?.own);
  const own = sent
    ? { latitude: sent.lat, longitude: sent.lon }
    : record.location;
  if (ownKind && own) map.own = { kind: ownKind, latitude: own.latitude, longitude: own.longitude, stale: false, frozen };

  const partner = record.status === 'matched' || frozen ? record.share?.partner : null;
  const partnerKind = driver ? 'person' : vehicle(record.partnerVehicle);
  if (partner && partnerKind) {
    map.partner = {
      kind: partnerKind,
      latitude: partner.lat,
      longitude: partner.lon,
      stale: !frozen && now > 0 && now - partner.at > LIVE_PARTNER_STALE_SECS,
      frozen,
    };
  }
  return map;
}
