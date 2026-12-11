// What the LIVE overlay shows, decided in one pure function.
//
// liveView(record) → the texts, details and buttons of the current screen.
//
// LiveOverlay.svelte only draws what this returns; it decides nothing. So
// every screen can be tested without an interface, and a new state of the
// session is a new branch here and nowhere else.

import { DOMAINS, detailsFor, type ModelConfig, type LocationValue } from '../hexmenu/domains';
import type { LiveRecord } from '../orchestrator/appStore';
import { LIVE_PILLS } from '../orchestrator/SharedValidationRules';

export type LiveButtonId = 'accept' | 'reject' | 'cancel' | 'done' | 'abort' | 'finish' | 'again';

export interface LiveButton {
  id: LiveButtonId;
  label: string;
  style: 'primary' | 'danger';
}

export interface LiveView {
  title: string | null;
  message: string | null;
  /** A pulsing dot with a line of text. */
  indicator: { tone: 'rider' | 'driver' | 'busy'; text: string } | null;
  /** One grey line, for example the route while searching. */
  hint: string | null;
  /** Pickup and drop as two rows. */
  route: { pickup: string; drop: string } | null;
  /** Labelled lines ("Carrying: …"). */
  details: { label: string; value: string }[];
  /** The ride request a driver decides on; its buttons sit inside the card. */
  card: { title: string } | null;
  /** Why the session is where it is, when that is worth telling. */
  notice: string | null;
  /** A standing reminder while the match is not yet made. */
  reminder: string | null;
  /** While a match stands: where the other side is, what he said, and the quick replies. */
  share: {
    position: string;
    partnerPill: string | null;
    pills: { id: string; label: string }[];
    pillStatus: string | null;
  } | null;
  /** The safety notes shown while a match stands. */
  safety: boolean;
  buttons: LiveButton[];
  /** While a match stands: what is asked before `abort` or `finish` is carried out. `code`: shown large. */
  confirm: Partial<Record<'abort' | 'finish', { title: string; code: string | null }>> | null;
}

const CANCEL = (label: string): LiveButton => ({ id: 'cancel', label, style: 'danger' });
const AGAIN = (label: string): LiveButton => ({ id: 'again', label, style: 'primary' });
const DONE: LiveButton = { id: 'done', label: 'Close', style: 'primary' };

function findModel(modelId: string): ModelConfig | null {
  for (const domain of DOMAINS) {
    const found = domain.models.find((m) => m.id === modelId);
    if (found) return found;
  }
  return null;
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

const EMPTY: LiveView = { title: null, message: null, indicator: null, hint: null, route: null, details: [], card: null, notice: null, reminder: null, share: null, safety: false, buttons: [], confirm: null };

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

const PILL_STATUS = { sending: 'Sending…', sent: '✓ Sent', arrived: '✓✓ Delivered' } as const;

/** "40 s ago" from the validated time; nothing while that is not known yet. */
function ago(now: number, at: number): string {
  if (!(now > 0)) return '';
  const secs = Math.max(0, now - at);
  return secs < 60 ? ` · ${secs} s ago` : ` · ${Math.floor(secs / 60)} min ago`;
}

function shareView(record: LiveRecord, other: string, now: number): LiveView['share'] {
  const share = record.share;
  if (!share) return null;
  const Other = other[0].toUpperCase() + other.slice(1);
  const p = share.partner;

  return {
    position: p ? `${Other} position: ${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}${ago(now, p.at)}` : `No position from the ${other} yet.`,
    partnerPill: share.partnerPill ? `The ${other}: ${PILL_LABELS[share.partnerPill.id] ?? share.partnerPill.id}${ago(now, share.partnerPill.at)}` : null,
    pills: record.status !== 'matched' ? [] : LIVE_PILLS[record.role === 'requester' ? 'requester' : 'provider'].map((id) => ({ id, label: PILL_LABELS[id] })),
    pillStatus: share.pill && record.status === 'matched' ? `${PILL_LABELS[share.pill.id] ?? share.pill.id} — ${PILL_STATUS[share.pill.status]}` : null,
  };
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
    const own = asRoute(record.content?.location);
    return {
      ...EMPTY,
      title: 'Driver Accepted!',
      message: 'A driver has accepted your ride — connected directly, peer-to-peer.',
      route: own ? { pickup: fmt(own.from), drop: fmt(own.to) } : null,
      share: shareView(record, 'driver', now),
      safety: SAFETY,
    };
  }

  const offered = asRoute(record.offer?.content?.location);
  const carrying = categoryLabel(record, record.offer?.content?.categoryId);
  return {
    ...EMPTY,
    title: 'Rider Matched!',
    message: 'Connected directly, peer-to-peer.',
    details: carrying ? [{ label: 'Carrying', value: carrying }] : [],
    route: offered ? { pickup: fmt(offered.from), drop: fmt(offered.to) } : null,
    share: shareView(record, 'rider', now),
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

  return {
    // now = 0: no "40 s ago" that would go on counting.
    ...matchView(record, 0),
    title: cancelled ? 'Ride cancelled' : 'Ride ended',
    message,
    safety: false,
    notice: record.partnerNotInformed ? 'Partner not informed yet' : null,
    buttons: rider ? [DONE] : [AGAIN('Offer Again'), DONE],
  };
}

function expiredView(record: LiveRecord, title: string, nobody: string, again: string): LiveView {
  if (record.endReason === 'connection_lost') {
    return { ...EMPTY, title: 'Connection Lost', message: 'The search ended because the connection was lost.', buttons: [AGAIN(again), DONE] };
  }
  return { ...EMPTY, title, message: nobody, buttons: [AGAIN(again), DONE] };
}

const noticeOf = (record: LiveRecord): string | null => (record.notice ? (NOTICES[record.notice] ?? null) : null);

/** The screen for this record, or null if there is nothing to show. */
export function liveView(record: LiveRecord, now = 0): LiveView | null {
  const view = viewOf(record, now);
  if (!view) return view;

  if (record.role === 'provider' && (record.status === 'searching' || record.status === 'matched')) {
    // The driver's position is what the search and the rider's map live from.
    return { ...view, reminder: 'Keep the app open — your position is only shared while it is.' };
  }
  if (record.status === 'searching' || record.status === 'confirming') {
    return { ...view, reminder: 'Keep the app open until the match is made.' };
  }
  return view;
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

      if (record.awaitingConfirmation) {
        return { ...EMPTY, title: 'Offering Rides', indicator: { tone: 'busy', text: 'Confirming with rider…' }, buttons: [CANCEL('Stop Offering')] };
      }

      const details: LiveView['details'] = [];
      if (carrying) details.push({ label: 'Carrying', value: carrying });
      const note = record.offer.content?.description;
      if (typeof note === 'string' && note) details.push({ label: 'Note', value: note });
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
