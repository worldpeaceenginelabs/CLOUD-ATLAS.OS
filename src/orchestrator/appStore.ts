/**
 * appStore.ts — The app's one Store instance (store.ts's generic
 * `createStore`), the shape it holds, and the named functions that write
 * it. Every write goes through one of them, except what this device
 * remembers (`device`): deviceStore.ts writes that.
 *
 * Two kinds of state live here:
 *   - The RAM projection described throughout orchestrator-prompt.md
 *     (records, the LIVE session, workflow status). The Orchestrator and the
 *     modules it runs write it; everything else only reads.
 *   - What the screen shows: hints, windows, tours, the selected record and
 *     the requests that windows and menu send to the Orchestrator.
 * The named functions are at the bottom of this file, so "who opens this
 * window?" is answered by searching for its function name.
 *
 * Kept in its own file, rather than inside the Orchestrator, so any consumer
 * can import the same singleton without reaching into it — store.ts
 * itself stays framework/app-agnostic; this file is the one place that decides
 * what `T` is for this app (exactly what store.ts's own docstring asks
 * the "higher-level orchestration code" to do).
 */

import type { RelayAdd, RelayEntry } from './relays';
import { derived } from 'svelte/store';
import { parseDeepLinkPath } from '../shared/windowLock';
import type { AppRequirement } from '../hexmenu/domains';
import { createStore, type Store } from '../store';
import type { InteractionMode, ModelConfig, VehicleDetails } from '../hexmenu/domains';
import type { Draft, LocalCoords, LocationResult, PickupRule } from '../hexmenu/Location';
import type { LiveButton } from '../live/liveRuntime';
import type { MenuRoute } from '../live/liveView';
import type { OnboardingStep, TourMenu, TourView } from '../onboarding/steps';
import type { DeviceFlag, DeviceMemos } from './deviceStore';

/** A single LIVE match/claim record, as far as the rest of the app needs to see it. */
export interface LiveRecord {
  kind: 'live';
  /** Stable id for this session's own claim/request — also used as the Cesium entity id when it has a location. */
  id: string;
  role: 'requester' | 'provider';
  model: string;
  /** 'confirming': the handshake with one driver is running. */
  status: 'searching' | 'confirming' | 'matched' | 'ended' | 'expired' | 'cancelled';
  /** Present once matched. */
  peerPubkey?: string;
  location: { latitude: number; longitude: number } | null;
  content: Record<string, unknown>;
  /**
   * Driver (provider) side only — the one rider currently offered for an
   * explicit Accept/Reject decision, or null when there's none pending.
   * Always null on a rider's (requester's) own record: Orchestrator's
   * toLiveRecord() only ever populates this for a provider session, so a
   * rider's UI structurally never sees another rider's candidate/offer
   * data, no matter what it reads off this record.
   */
  offer: { requestId: string; content: Record<string, unknown> } | null;
  /** Why the session is where it is when that is worth telling (a handshake that did not work out); a code the view turns into a text. */
  notice: string | null;
  /** Rider: how many drivers have declined this search. */
  declines?: number;
  /** Why a session that is over is over (a code the view turns into a text). */
  endReason: string | null;
  /** After a ride: the person has blocked the other side. */
  partnerBlocked?: boolean;
  /** Searching, but the first claim has not got through yet. */
  unsent?: boolean;
  /** Driver only: his own vehicle as this device remembers it (for "Share Ride"). */
  vehicle?: VehicleDetails | null;
  /** The match: both positions and quick replies. After the end it stays as it was. */
  share: {
    own: { lat: number; lon: number } | null;
    partner: { lat: number; lon: number; at: number } | null;
    /** Rider only: plate and color of the matched driver's vehicle. */
    partnerVehicle: VehicleDetails | null;
    pill: { id: string; status: 'sending' | 'sent' | 'arrived' } | null;
    partnerPill: { id: string; at: number } | null;
  } | null;
}

/** A new LIVE ride from the tap (submit, "Offer Again", "Search Again") until it runs, and why it did not start. */
export interface LiveStart {
  role: LiveRecord['role'];
  /** What the LiveView says about it, in the place of its indicator. */
  text: string;
  /** True while the app is at it; false: `text` is why nothing started. */
  busy: boolean;
}

/** Parsed web deep link: `/<domain>/<author-pubkey-hex>/<dTag>/<uid>`. `domain` is a Cloud Atlas domain id, or `mission` for a Mission. Author and d-tag name the slot, `uid` the entry: another one on the same slot is not what the link means. */
export interface DeepLink {
  domain: string;
  author: string;
  dTag: string;
  uid: string;
}

/** A single LISTING record, as far as the rest of the app needs to see it. */
export interface ListingRecord {
  kind: 'listing';
  /** `${author}:${dTag}` — the record's logical (application-level) identity. */
  id: string;
  /** The actual Nostr event id of the current version of this listing — used to detect that a newer version arrived (edit conflict detection), never for application-level identity/dedup or links (that's `id`/`dTag`, which stays stable across republishes; `eventId` changes on every update). */
  eventId: string;
  author: string;
  /** The slot: one of the fixed `d` tags (SharedValidationRules.slotIds). */
  dTag: string;
  /** The random number of the entry. A new entry on the same slot has another one. */
  uid: string;
  domain: string;
  model: string;
  /** Unix seconds. The event's `created_at` — seeds the stale-event guard from the local cache after a reload. */
  createdAt: number;
  expiresAt: number;
  location: { latitude: number; longitude: number } | null;
  /** Parsed detail content as published (title, category, description, contact, interactionMode, ...). */
  content: Record<string, unknown>;
}

/**
 * A mission's location — Point or Area only (never Route; see
 * orchestrator-prompt-mission.md §2). `area` reuses cesium/pickArea.ts's
 * own BoundingBox shape verbatim (west/south/east/north) rather than
 * inventing a new geometry.
 */
export type MissionLocation =
  | { kind: 'point'; latitude: number; longitude: number }
  | { kind: 'area'; west: number; south: number; east: number; north: number };

/** A mission's four lanes, each an optional URL except Brainstorming, which is required. Empty string = not set. Field names match missions/SwarmGovernance.svelte's existing LaneId contract verbatim (including "meetanddo", not "meetAndDo"). */
export interface MissionLanes {
  brainstorming: string;
  meetanddo: string;
  petition: string;
  crowdfunding: string;
}

/** A single Mission, as far as the rest of the app needs to see it. Logically separate from LIVE/LISTING (its own Store slice, its own Nostr kind). Expires like a listing, just on a much longer clock (MISSION_TTL_DAYS); every republish (create or edit-save) renews it. */
export interface MissionRecord {
  kind: 'mission';
  /** `${author}:${dTag}` — the record's logical (application-level) identity, same convention as ListingRecord. */
  id: string;
  /** The actual Nostr event id of the current version — same convention as ListingRecord.eventId. */
  eventId: string;
  author: string;
  /** The slot, as ListingRecord.dTag. */
  dTag: string;
  /** The random number of the mission: an edit keeps it. */
  uid: string;
  location: MissionLocation;
  /** Unix seconds. The event's `created_at` — seeds the stale-event guard from the local cache after a reload. */
  createdAt: number;
  /** Unix seconds. From the event's NIP-40 `expiration` tag. Required: events without a valid tag (or one beyond MISSION_TTL_DAYS from now) are discarded on receipt. */
  expiresAt: number;
  content: {
    title: string;
    description: string;
    lanes: MissionLanes;
  };
}

/** One row of the search result list, prepared by the Orchestrator so the list component only has to draw it. */
export type ListingViewRow =
  | {
      type: 'listing';
      /** The record's logical id (`${author}:${dTag}`). */
      id: string;
      title: string;
      /** Display name(s) of the listing's category/categories. */
      category: string;
      /** "Departure …" or "Date & Time …"; null for a listing without a date. */
      dated: string | null;
      /** Unix seconds. */
      expiresAt: number;
      interactionMode: InteractionMode;
    }
  | {
      /** A stretch of time nobody has loaded completely: listings published in [lo, hi] (unix seconds) may exist. */
      type: 'gap';
      key: string;
      lo: number;
      hi: number;
    };

/** What the search result list shows — the Orchestrator's one projection of the active LISTING search (null = no list open). */
export interface ListingViewState {
  mode: 'map' | 'online';
  /** Heading: where the list looks, e.g. 'Nearby · ~5 km'. */
  areaLabel: string;
  /** Epoch ms of the newest successful relay fetch of this search, or null before the first one. */
  updatedAt: number | null;
  /** True once the newest page of the area was answered by all relays of the asked section; null while the area is not loaded yet in this search. */
  complete: boolean | null;
  rows: ListingViewRow[];
  /** Map search only: the area can be widened (this one is loaded all the way down). */
  canWiden: boolean;
  /** Map search only: the list is on the wider area and can go back to nearby. */
  canNarrow: boolean;
}

/** Ask the details panel to show a record: after a publish, or from a list row. */
export interface OpenRequest {
  record: ListingRecord | MissionRecord;
  /** Fly the camera to the record's location first (ignored if it has none). */
  fly: boolean;
  /** The record is not part of the drawn set: draw a marker for it that disappears together with the panel. */
  temporary: boolean;
  /** Distinguishes a repeated request for the same record. */
  nonce: number;
}

/** What the HexMenu hands over on submit: the chosen model and what was filled in (anypay, location, the details). */
export interface HexMenuPayload {
  domain: string;
  model: string;
  content: Record<string, any>;
}

/** A newly created or edited Mission, as the form hands it over. */
export interface MissionSubmission {
  /** Set when an existing mission is edited: which one. */
  edit?: { id: string; uid: string };
  title: string;
  description: string;
  location: MissionLocation;
  lanes: MissionLanes;
}

/**
 * Something a window or the menu asks the Orchestrator to do. It waits in `requests` until the Orchestrator
 * takes it (takeRequests), so a request is carried out exactly once, in the order it was made.
 */
export type OrchestratorRequest =
  | { type: 'submit'; payload: HexMenuPayload; action: 'offer' | 'search' }
  /** Owner-initiated deletion; `kind` picks which of the two (otherwise identical) tombstone flows applies. */
  | { type: 'delete'; id: string; kind: 'listing' | 'mission' }
  /** Someone else's entry, or everything of its author, is not to be seen any more. */
  | { type: 'block'; target: BlockTarget; everything: boolean }
  | { type: 'mission'; mission: MissionSubmission; nonce: number }
  /** A key pasted into the profile panel. */
  | { type: 'importKey'; input: string }
  /** A button of the LIVE card; `pillId` only with the quick replies. */
  | { type: 'live'; button: LiveButton; pillId?: string }
  /** A row of the result list was clicked. */
  | { type: 'openFromList'; id: string }
  | { type: 'listGap'; lo: number; hi: number }
  | { type: 'listScope'; scope: 'nearby' | 'wider' }
  | { type: 'closeList' }
  /** Another category or model under LISTINGS: the search is over. */
  | { type: 'endSearch' }
  /** The "Abort" of the status pill. */
  | { type: 'abort' }
  /** A relay entered by hand in the profile. */
  | { type: 'addRelay'; input: string };

/** What the tooltip over the globe says: the description and examples of the model that is chosen in the menu. */
export type Tooltip = Pick<ModelConfig, 'description' | 'examples'>;

/** A tour (the app's first-run tour, or a window's first-time tour); `flag` is what the device remembers once it was shown. */
export interface WindowTour {
  steps: OnboardingStep[];
  align: 'center' | 'left';
  flag: DeviceFlag;
}

/**
 * What the share window needs. A record brings `domain`, `author` and `dTag` (its own link); anything else brings a
 * `url` and a `text`. `tag` says who asked, so that only the asker hears of a share (see `takeShare`).
 */
export interface MarketingRequest {
  title: string;
  domain?: string;
  author?: string;
  dTag?: string;
  uid?: string;
  text?: string;
  url?: string;
  tag?: string;
}

/** The one entry "Block" was tapped on. */
export type BlockTarget = Pick<ListingRecord | MissionRecord, 'kind' | 'author' | 'dTag' | 'uid'>;

/** Who asked for the location dialog; the answer goes back to that one. */
export type LocationAsker = 'entity' | 'mission' | 'hexmenu';

/**
 * The location dialog is open for `asker`. Only the menu starts it with a route, a place to start from and a rule
 * for the pickup.
 */
export interface LocationPick {
  asker: LocationAsker;
  geometry: 'point' | 'route' | 'area';
  /** A route or a point as it was last confirmed: the dialog opens showing it. */
  initialFrom?: LocalCoords | null;
  initialTo?: LocalCoords | null;
  /** Without a rule the pickup may be anywhere. */
  pickup?: PickupRule | null;
}

/** The windows of the menu: only one is open at a time. */
export type MenuWindowName =
  | 'details' | 'anypay' | 'location' | 'mission1' | 'mission2' | 'omnipedia' | 'operatorAgreement';

/** Opens a window of the menu; the location dialog and the Operator Agreement bring what they need. */
export type MenuRequest =
  | { name: Exclude<MenuWindowName, 'location' | 'operatorAgreement'> }
  | { name: 'location'; pick: Omit<LocationPick, 'asker'> }
  /** `hexId`: the hex that was held back; it is tapped again once the agreement is accepted. */
  | { name: 'operatorAgreement'; hexId: string };

/** What waits for a Yes or No while the open window has unsaved work: another window, or (`name: null`) none. */
export type MenuSwitch = MenuRequest | { name: null };

/** What the first start asks: a key or a fresh start (`choose`), then the backup of the key (`backup`). */
export interface FirstStart {
  step: 'choose' | 'backup';
  /** Why the key just entered was rejected, or a new key could not be saved. */
  error: 'invalid' | 'failed' | null;
}

/** What the location dialog came back with, until its asker has taken it. */
export interface LocationAnswer {
  asker: LocationAsker;
  result: LocationResult;
}

/** What the menu says to the map: which mode is chosen, and the location that is chosen or still being picked. */
export interface MenuOnMap {
  live: boolean;
  listings: boolean;
  route: MenuRoute | null;
  /** The chosen location where it is one point. */
  pin: { latitude: number; longitude: number } | null;
}

export interface AppState {
  /** True while a discovery/synchronization cycle for the most recent payload is still running (orchestrator-prompt.md §7). */
  /** Set with the tap on submit, before anything else happens; HexMenu is locked while it is. */
  submitting: boolean;
  inFlight: boolean;
  /** The current LIVE session's public view, if any (LIVE has no persisted history — one at a time, see §11). */
  live: LiveRecord | null;
  /** A new ride on its way, or why it did not start; shown by the LiveView. Null otherwise. */
  liveStart: LiveStart | null;
  /** True from a rider's "Search Again" until the menu has opened the route dialog again (new pickup, same drop). */
  repick: boolean;
  /** The validated time (unix seconds) while a LIVE ride shows ages ("40 s ago"); 0 until it is known. Refreshed every few seconds by the Orchestrator. */
  liveNow: number;
  /** True once the start has looked for a stored LIVE session (and taken it up, if there was one). */
  liveRestored: boolean;
  /** The LISTING records drawn on the map: the caller's own plus the results of the active map search, keyed by `${author}:${dTag}`. Everything ever received lives in the local cache (IndexedDB), not here. */
  listings: Record<string, ListingRecord>;
  /** All known Missions, keyed by `${author}:${dTag}` — logically separate from live/listings (orchestrator-prompt-mission.md §9), a different Store slice entirely, not commingled with either. */
  missions: Record<string, MissionRecord>;
  /** The active LISTING search as the result list shows it. Null when no list is open. */
  listingView: ListingViewState | null;
  /** The newest request to show a record in the details panel (see OpenRequest). Null = nothing requested, or the list that requested it was closed. */
  openRequest: OpenRequest | null;
  /** Last user-facing validation/operational error, if any (e.g. a lead-time violation on publish). Cleared on the next successful operation. */
  lastError: string | null;
  /** The person has closed the status pill of the running workflow. */
  statusHidden: boolean;
  /** This client's own public key, once known (set once, right after the Nostr client is created) — lets any reader determine "am I the author of this record" without talking to Nostr itself. */
  ownPubkey: string | null;
  /** True once a key was imported and saved: the running Nostr client still uses the old key, the app has to be reloaded. */
  reloadRequired: boolean;
  /** Why the last key import was rejected (not a valid key / could not be saved). Cleared on the next attempt. */
  keyImportError: 'invalid' | 'failed' | null;
  /** What this device remembers (hints seen, choices made), loaded once at the start; see deviceStore.ts. Empty until then. */
  device: Partial<DeviceMemos>;

  // ── Orchestrator status, shown by the status pill ──
  /** How many relays are connected right now. */
  connectedRelays: number;
  /** Without a relay for a while, not just while the connections are built anew. */
  relaysLost: boolean;
  /** The running workflow publishes: it cannot be aborted. */
  publishing: boolean;
  /** The relays a listing search is waiting for: how many of them are through. Null while it waits for none. */
  asking: { done: number; total: number } | null;
  /** What the running workflow says it is doing, in the status pill; null: just that it is synchronizing. */
  busyText: string | null;
  /** Ids of the own listings and missions whose deletion not every section has confirmed yet. */
  deleting: string[];
  /** A LIVE ride's last message still waits in the outbox: the Android app stays awake for it. */
  rideSending: boolean;
  /** The mission that was last handed over for publishing: what became of it. */
  missionSave: { nonce: number; status: 'saving' | 'saved' | 'failed' } | null;

  // ── Relays, shown in the profile ──
  /** All relays that are used or have errors (relays.ts). */
  relays: RelayEntry[];
  /** The relay entered by hand: under test, or what became of it. */
  relayAdd: { input: string; result: RelayAdd | 'testing' } | null;

  // ── Requests to the Orchestrator (see OrchestratorRequest) ──
  requests: OrchestratorRequest[];

  // ── Hints ──
  tooltip: Tooltip | null;
  /** What the "Get the full app" window says and offers; null while it is closed. */
  needApp: AppRequirement | null;
  /** The text of the toast; null while there is none. */
  toast: string | null;
  /** The entry "Block" was tapped on, while the person is asked what to block. */
  blockQuestion: BlockTarget | null;

  // ── Links (App.svelte reads the address; windowLock.ts takes the ones other windows leave) ──
  /** A link that waits until the app is open and it is known whether a ride runs. */
  pendingLink: DeepLink | null;
  /** A link a second window has left, waiting for Yes or No. */
  offeredLink: DeepLink | null;
  /** The link that is opened now: fetched by the Orchestrator, selected by the EntityLayer. */
  deepLink: DeepLink | null;

  // ── Windows ──
  aboutOpen: boolean;
  missionTVOpen: boolean;
  /** What the open tour wants the menu to show and keep lit (the first-run tour points at hexes of closed rows). */
  tourMenu: (TourMenu & { lit: string[] }) | null;
  /** The tour that is up: the first-run tour of the app, or the one a window has started for itself. */
  tour: WindowTour | null;
  /** The event time whose three-way view is open (a local time with offset), or null. */
  timeModal: string | null;
  marketing: MarketingRequest | null;
  /** The `tag` of the share window that a share was made in, until its asker has taken it. */
  shared: string | null;
  locationPick: LocationPick | null;
  locationAnswer: LocationAnswer | null;
  /** The route the location dialog shows just now: the map draws it. */
  locationDraft: Draft | null;

  // ── The windows of the menu (hexmenu/HexMenu.svelte opens them; OverlayLayer.svelte shows most of them) ──
  /** The one that is open. */
  menuWindow: MenuWindowName | null;
  /** The open window has work that is not saved: replacing it asks first. */
  menuDirty: boolean;
  /** Waiting for the answer to that question. */
  menuSwitch: MenuSwitch | null;
  /** The hex the Operator Agreement was asked for, while it is open. */
  operatorPending: string | null;
  /** The hex to tap again, once the Operator Agreement was accepted. */
  operatorReplay: string | null;

  // ── The first start in an app shell (before the splash) ──
  firstStart: FirstStart | null;

  // ── The record the details panel shows, and the profile panel ──
  /** Only the id is kept: the record itself is looked up in the Store (see `selectedRecord`), so an edited version replaces the one on screen. */
  selectedId: string | null;
  /** A record opened on request that is not part of the drawn set. A snapshot: it gets a marker of its own that goes away with it. */
  temporaryRecord: ListingRecord | MissionRecord | null;
  profileOpen: boolean;

  // ── What the menu tells the map ──
  menuOnMap: MenuOnMap;
}

const initialState: AppState = {
  submitting: false,
  inFlight: false,
  live: null,
  liveStart: null,
  repick: false,
  liveNow: 0,
  liveRestored: false,
  listings: {},
  missions: {},
  listingView: null,
  openRequest: null,
  lastError: null,
  statusHidden: false,
  ownPubkey: null,
  reloadRequired: false,
  keyImportError: null,
  device: {},
  connectedRelays: 0,
  relaysLost: false,
  publishing: false,
  asking: null,
  busyText: null,
  deleting: [],
  rideSending: false,
  missionSave: null,
  relays: [],
  relayAdd: null,
  requests: [],
  tooltip: null,
  needApp: null,
  toast: null,
  blockQuestion: null,
  pendingLink: null,
  offeredLink: null,
  deepLink: null,
  aboutOpen: false,
  missionTVOpen: false,
  tourMenu: null,
  tour: null,
  timeModal: null,
  marketing: null,
  shared: null,
  locationPick: null,
  locationAnswer: null,
  locationDraft: null,
  menuWindow: null,
  menuDirty: false,
  menuSwitch: null,
  operatorPending: null,
  operatorReplay: null,
  firstStart: null,
  selectedId: null,
  temporaryRecord: null,
  profileOpen: false,
  menuOnMap: { live: false, listings: false, route: null, pin: null },
};

export const appStore: Store<AppState> = createStore(initialState);

// ═══════════════════════════════════════════════════════════════════
// Named writes for what the screen shows
// ═══════════════════════════════════════════════════════════════════
//
// Every window, hint and request is opened, closed and changed here and nowhere else. Components read the Store
// and call these; the Orchestrator takes the requests (takeRequests).

/** Live: from searching or offering until the ride is over. */
export const isLive = (status: string | undefined) =>
  status === 'searching' || status === 'confirming' || status === 'matched';

// ─── Requests to the Orchestrator ────────────────────────────────

function ask(request: OrchestratorRequest, patch: Partial<AppState> = {}) {
  appStore.update((s) => ({ ...s, ...patch, requests: [...s.requests, request] }));
}

/** The tap on submit. The menu locks with it, before anything is awaited; the Orchestrator lets go once the submit is dealt with. */
export function requestSubmit(payload: HexMenuPayload, action: 'offer' | 'search') {
  ask({ type: 'submit', payload, action }, { submitting: true });
}

/** The owner's Delete of a listing or a mission. */
export function requestDelete(id: string, kind: 'listing' | 'mission') {
  ask({ type: 'delete', id, kind });
}

/** "Block" on someone else's entry: the person is asked what to block. */
export function askBlock({ kind, author, dTag, uid }: ListingRecord | MissionRecord) {
  appStore.update((s) => ({ ...s, blockQuestion: { kind, author, dTag, uid } }));
}

export function closeBlockQuestion() {
  appStore.update((s) => (s.blockQuestion ? { ...s, blockQuestion: null } : s));
}

/** The answer: everything of the author, or this one entry. */
export function requestBlock(everything: boolean) {
  const target = appStore.get().blockQuestion;
  if (target) ask({ type: 'block', target, everything }, { blockQuestion: null });
}

let missionNonce = 0;

/** A newly created or edited mission. Returns the number under which `missionSave` says what became of it. */
export function requestMission(mission: MissionSubmission): number {
  const nonce = ++missionNonce;
  ask({ type: 'mission', mission, nonce }, { missionSave: { nonce, status: 'saving' } });
  return nonce;
}

/** A key pasted into the profile panel. */
export function requestAddRelay(input: string) {
  ask({ type: 'addRelay', input });
}

export function requestKeyImport(input: string) {
  ask({ type: 'importKey', input });
}

/** A button of the LIVE card. */
export function tapLive(button: LiveButton, pillId?: string) {
  ask({ type: 'live', button, pillId });
}

/** A row of the result list was clicked. */
export function requestOpenFromList(id: string) {
  ask({ type: 'openFromList', id });
}

/** "Load" on a gap in the result list: the stretch of time [lo, hi] (unix seconds). */
export function requestListGap(lo: number, hi: number) {
  ask({ type: 'listGap', lo, hi });
}

/** "Search wider area" / "Back to nearby". */
export function requestListScope(scope: 'nearby' | 'wider') {
  ask({ type: 'listScope', scope });
}

/** The ✕ of the result list. */
export function requestCloseList() {
  ask({ type: 'closeList' });
}

/** Another category or model is chosen: the search ends, its listings leave the map. */
export function requestEndSearch() {
  ask({ type: 'endSearch' });
}

/** The "Abort" of the status pill. */
export function requestAbort() {
  ask({ type: 'abort' });
}

/** Hands the waiting requests, oldest first, to the Orchestrator and clears them: each is carried out once. */
export function takeRequests(): OrchestratorRequest[] {
  const { requests } = appStore.get();
  if (!requests.length) return requests;
  appStore.update((s) => ({ ...s, requests: [] }));
  return requests;
}

// ─── Orchestrator status (the Orchestrator writes, the status pill and the LIVE card read) ───

export function setOwnPubkey(ownPubkey: string) {
  appStore.update((s) => ({ ...s, ownPubkey }));
}

/** What became of a key import; null: a new attempt begins. An imported key is used after a reload. */
export function setKeyImport(outcome: 'ok' | 'invalid' | 'failed' | null) {
  appStore.update((s) => (outcome === 'ok' ? { ...s, reloadRequired: true } : { ...s, keyImportError: outcome }));
}

export function setConnectedRelays(count: number) {
  appStore.update((s) => (s.connectedRelays === count ? s : { ...s, connectedRelays: count }));
}

export function setRelaysLost(lost: boolean) {
  appStore.update((s) => (s.relaysLost === lost ? s : { ...s, relaysLost: lost }));
}

/** A workflow begins; `publishing` ones cannot be aborted. */
export function startWorkflow(publishing: boolean) {
  appStore.update((s) => ({ ...s, inFlight: true, publishing, lastError: null, statusHidden: false }));
}

/** The workflow is over; `error`: why it failed. */
export function stopWorkflow(error: string | null) {
  appStore.update((s) => ({ ...s, inFlight: false, publishing: false, busyText: null, lastError: error, statusHidden: false }));
  if (error) expireError();
}

/** HexMenu locked itself with the tap on submit (requestSubmit); this lets go once the submit is dealt with. */
export function releaseSubmit() {
  appStore.update((s) => (s.submitting ? { ...s, submitting: false } : s));
}

export function setAsking(asking: AppState['asking']) {
  appStore.update((s) => (s.asking === asking ? s : { ...s, asking }));
}

export function setBusyText(busyText: string | null) {
  appStore.update((s) => (s.busyText === busyText ? s : { ...s, busyText }));
}

export function setDeleting(ids: string[]) {
  appStore.update((s) => (s.deleting.join() === ids.join() ? s : { ...s, deleting: ids }));
}

export function setRideSending(rideSending: boolean) {
  appStore.update((s) => (s.rideSending === rideSending ? s : { ...s, rideSending }));
}

export function finishMissionSave(nonce: number, saved: boolean) {
  appStore.update((s) => (s.missionSave?.nonce === nonce ? { ...s, missionSave: { nonce, status: saved ? 'saved' : 'failed' } } : s));
}

/** A message in the status pill that does not end a running workflow. */
export function showError(message: string) {
  appStore.update((s) => ({ ...s, lastError: message }));
  expireError();
}

const ERROR_MS = 6000;
let errorTimer: ReturnType<typeof setTimeout> | undefined;

/** An error in the status pill goes away by itself. */
function expireError() {
  clearTimeout(errorTimer);
  errorTimer = setTimeout(clearError, ERROR_MS);
}

/** A tap on the status pill: its error is gone, and a running workflow goes on without it. */
export function closeStatus() {
  appStore.update((s) => ({ ...s, lastError: null, statusHidden: s.inFlight }));
}

// ─── Listings and missions: the one place where the drawn ones change ───

/**
 * A listing or mission as it is now. Another random number on its slot is another entry: what showed the old one
 * closes. The same entry in a newer version replaces the one shown on its own.
 */
function seen(s: AppState, record: ListingRecord | MissionRecord): AppState {
  const temporary = s.temporaryRecord?.id === record.id ? s.temporaryRecord : null;
  const held = s.listings[record.id] ?? s.missions[record.id] ?? temporary;
  if (!held) return s;
  if (held.uid !== record.uid) return without(s, record.id);
  return temporary ? { ...s, temporaryRecord: record } : s;
}

function without(s: AppState, id: string): AppState {
  const { [id]: _listing, ...listings } = s.listings;
  const { [id]: _mission, ...missions } = s.missions;

  return {
    ...s,
    listings: id in s.listings ? listings : s.listings,
    missions: id in s.missions ? missions : s.missions,
    selectedId: s.selectedId === id ? null : s.selectedId,
    temporaryRecord: s.temporaryRecord?.id === id ? null : s.temporaryRecord,
  };
}

/** A record that is not drawn still has to replace what is on screen. */
export function noteRecord(record: ListingRecord | MissionRecord) {
  appStore.update((s) => seen(s, record));
}

/** A listing or mission enters the drawn set, or a newer version of it. */
export function putRecord(record: ListingRecord | MissionRecord) {
  appStore.update((s) => {
    const next = seen(s, record);
    return record.kind === 'listing'
      ? { ...next, listings: { ...next.listings, [record.id]: record } }
      : { ...next, missions: { ...next.missions, [record.id]: record } };
  });
}

/** A listing or mission is gone: from the list, the map and the open details. */
export function dropRecord(id: string) {
  appStore.update((s) => without(s, id));
}

/** The drawn listings as a whole: the own ones and the results of the map search. */
export function setListings(listings: Record<string, ListingRecord>) {
  appStore.update((s) => ({ ...s, listings }));
}

/** The search result list as it is now; null: no list. */
export function setListingView(listingView: ListingViewState | null) {
  appStore.update((s) => (listingView === null && s.listingView === null ? s : { ...s, listingView }));
}

/** The list closes, and what it showed with a marker of its own goes with it. */
export function closeListingView() {
  appStore.update((s) => ({ ...s, listingView: null, openRequest: s.openRequest?.temporary ? null : s.openRequest }));
}

// ─── The LIVE ride (liveRuntime.ts writes, the LiveView and the map read) ───

export function setLive(live: LiveRecord | null) {
  appStore.update((s) => ({ ...s, live }));
}

/** A new ride on its way, or why it did not start; null once it runs or is not wanted any more. */
export function setLiveStart(liveStart: LiveStart | null) {
  appStore.update((s) =>
    liveStart ? { ...s, liveStart, lastError: null } : s.liveStart ? { ...s, liveStart } : s,
  );
}

export function setLiveNow(liveNow: number) {
  appStore.update((s) => (s.liveNow === liveNow ? s : { ...s, liveNow }));
}

/** The start has looked for a stored ride. */
export function setLiveRestored() {
  appStore.update((s) => (s.liveRestored ? s : { ...s, liveRestored: true }));
}

/** "Search Again" of a rider: the menu opens the route dialog once more (see finishRepick). */
export function askRepick() {
  appStore.update((s) => ({ ...s, repick: true }));
}

// ─── Relays ──────────────────────────────────────────────────────

export function setRelayList(relays: RelayEntry[]) {
  appStore.update((s) => ({ ...s, relays }));
}

export function setRelayAdd(relayAdd: AppState['relayAdd']) {
  appStore.update((s) => ({ ...s, relayAdd }));
}

// ─── Hints ───────────────────────────────────────────────────────

export function showTooltip(model: Tooltip | null) {
  appStore.update((s) => (s.tooltip === model ? s : { ...s, tooltip: model }));
}

/** Opens the "Get the full app" window; a hex that does not work here asks for it. */
export function askForApp(required: AppRequirement) {
  appStore.update((s) => ({ ...s, needApp: required }));
}

export function closeNeedApp() {
  appStore.update((s) => ({ ...s, needApp: null }));
}

const TOAST_MS = 3000;
let toastTimer: ReturnType<typeof setTimeout> | undefined;

export function showToast(text: string) {
  clearTimeout(toastTimer);
  appStore.update((s) => ({ ...s, toast: text }));
  toastTimer = setTimeout(closeToast, TOAST_MS);
}

export function closeToast() {
  clearTimeout(toastTimer);
  appStore.update((s) => (s.toast === null ? s : { ...s, toast: null }));
}

/** A hex or button that works only in the app. */
export function showAppOnly() {
  showToast('This works only in the Cloud Atlas OS app.');
}

/** The last error is cleared by the next tap on a hex. */
export function clearError() {
  appStore.update((s) => (s.lastError === null ? s : { ...s, lastError: null }));
}

// ─── Links ───────────────────────────────────────────────────────

const NO_LINKS = 'You can’t open links while live.';
const NOT_A_LINK = 'That is not a Cloud Atlas OS link.';

/** A link the app was opened with, or one pasted into it: it waits until `settlePendingLink` may open it. */
export function receiveLink(link: DeepLink) {
  appStore.update((s) => ({ ...s, pendingLink: link }));
}

/**
 * A pasted link: the whole https link or just the path; only the path counts. False if it is not one of ours, which
 * the person is told.
 */
export function receivePastedLink(text: string): boolean {
  const link = parseDeepLinkPath(text.trim().replace(/^https?:\/\/[^/]+/i, '').split(/[?#]/)[0]);
  if (!link) {
    showToast(NOT_A_LINK);
    return false;
  }
  closeAbout();
  receiveLink(link);
  return true;
}

/** A link a second window has left: asked about with Yes or No, but not while a ride runs. */
export function offerLink(link: DeepLink) {
  if (isLive(appStore.get().live?.status)) showToast(NO_LINKS);
  else appStore.update((s) => ({ ...s, offeredLink: link }));
}

export function declineLink() {
  appStore.update((s) => ({ ...s, offeredLink: null }));
}

/** "Yes": the offered link waits like any other until it may open. */
export function acceptOfferedLink() {
  appStore.update((s) => ({ ...s, pendingLink: s.offeredLink, offeredLink: null }));
}

/** The one way a link gets opened: never while a ride runs. The Orchestrator calls it once the app is open, the tour is closed and it is known whether a ride runs. */
export function settlePendingLink() {
  const { pendingLink, live } = appStore.get();
  if (!pendingLink) return;
  if (isLive(live?.status)) {
    appStore.update((s) => ({ ...s, pendingLink: null }));
    showToast(NO_LINKS);
  } else {
    // A copy, so that the same link opened twice is a new link for whoever watches `deepLink`.
    appStore.update((s) => ({ ...s, pendingLink: null, deepLink: { ...pendingLink } }));
  }
}

// ─── Windows ─────────────────────────────────────────────────────

export function openAbout() {
  appStore.update((s) => ({ ...s, aboutOpen: true }));
}

export function closeAbout() {
  appStore.update((s) => ({ ...s, aboutOpen: false }));
}

export function openMissionTV() {
  appStore.update((s) => ({ ...s, missionTVOpen: true }));
}

export function closeMissionTV() {
  appStore.update((s) => ({ ...s, missionTVOpen: false }));
}

/** What the tour is pointing at now: the menu rows it wants open, and the hexes it wants lit. */
export function setTourMenu(view: TourView) {
  const { menu, target } = view;
  appStore.update((s) => ({ ...s, tourMenu: menu ? { ...menu, lit: [target ?? []].flat() } : null }));
}

export function openTour(tour: WindowTour) {
  appStore.update((s) => ({ ...s, tour }));
}

/** Closes the tour. Given its steps, only if that tour is the one open: a window going away takes down its own tour only. */
export function closeTour(steps?: OnboardingStep[]) {
  appStore.update((s) => (s.tour && (!steps || s.tour.steps === steps) ? { ...s, tour: null, tourMenu: null } : s));
}

export function openTime(value: string) {
  appStore.update((s) => ({ ...s, timeModal: value }));
}

export function closeTime() {
  appStore.update((s) => (s.timeModal === null ? s : { ...s, timeModal: null }));
}

export function openMarketing(request: MarketingRequest) {
  appStore.update((s) => ({ ...s, marketing: request, shared: null }));
}

export function closeMarketing() {
  appStore.update((s) => (s.marketing === null ? s : { ...s, marketing: null }));
}

/** A share was made in the open share window: its asker (the `tag` of the request) hears of it with `takeShare`. */
export function reportShare() {
  appStore.update((s) => (s.marketing?.tag ? { ...s, shared: s.marketing.tag } : s));
}

/** Whether a share was made for `tag`, once. */
export function takeShare(tag: string): boolean {
  if (appStore.get().shared !== tag) return false;
  appStore.update((s) => ({ ...s, shared: null }));
  return true;
}

// ─── The windows of the menu: one is open at a time ──────────────

/** The window goes and takes with it what only it held: the hex the agreement was asked for, the menu's location dialog. */
function leaveMenuWindow(s: AppState): AppState {
  const own = s.locationPick?.asker === 'hexmenu';
  return {
    ...s,
    menuWindow: null,
    menuDirty: false,
    menuSwitch: null,
    operatorPending: null,
    locationPick: own ? null : s.locationPick,
    locationDraft: own ? null : s.locationDraft,
  };
}

function showMenuWindow(s: AppState, request: MenuRequest): AppState {
  const shown: AppState = { ...leaveMenuWindow(s), menuWindow: request.name };
  if (request.name === 'location') {
    return { ...shown, locationPick: { asker: 'hexmenu', ...request.pick }, locationAnswer: null };
  }
  if (request.name === 'operatorAgreement') return { ...shown, operatorPending: request.hexId };
  return shown;
}

/** The one rule: a window replaces the open one, and with unsaved work in it the person is asked first (`menuSwitch`). */
function changeMenuWindow(s: AppState, to: MenuSwitch): AppState {
  if (s.menuWindow && s.menuDirty) return { ...s, menuSwitch: to };
  return to.name ? showMenuWindow(s, to) : leaveMenuWindow(s);
}

/** A hex that opens a window of the menu. */
export function openMenuWindow(request: MenuRequest) {
  appStore.update((s) => {
    if (s.menuWindow !== request.name) return changeMenuWindow(s, request);
    // The hex of the open window changes nothing; only the agreement notes the hex it was asked for now.
    return request.name === 'operatorAgreement' ? { ...s, operatorPending: request.hexId } : s;
  });
}

/** A hex that opens a window, or closes it if it is the one that is open. */
export function toggleMenuWindow(name: 'mission1' | 'mission2' | 'omnipedia') {
  appStore.update((s) => changeMenuWindow(s, s.menuWindow === name ? { name: null } : { name }));
}

/** Any other tap on the menu: the open window goes. */
export function dismissMenuWindow() {
  appStore.update((s) => (s.menuWindow ? changeMenuWindow(s, { name: null }) : s));
}

/** The ✕ of a window, or a window that is done: it goes without asking. */
export function closeMenuWindow() {
  appStore.update((s) => (s.menuWindow ? leaveMenuWindow(s) : s));
}

/** The window says whether it has unsaved work. Only the window that is open counts. */
export function setMenuWindowDirty(name: MenuWindowName, dirty: boolean) {
  appStore.update((s) => (s.menuWindow === name && s.menuDirty !== dirty ? { ...s, menuDirty: dirty } : s));
}

/** "Yes": the window that was asked about is replaced. */
export function confirmMenuSwitch() {
  appStore.update((s) => (s.menuSwitch ? (s.menuSwitch.name ? showMenuWindow(s, s.menuSwitch) : leaveMenuWindow(s)) : s));
}

export function declineMenuSwitch() {
  appStore.update((s) => (s.menuSwitch ? { ...s, menuSwitch: null } : s));
}

/** The agreement was accepted: the hex that was held back is to be tapped again (`takeOperatorReplay`). */
export function replayHeldHex() {
  appStore.update((s) => ({ ...leaveMenuWindow(s), operatorReplay: s.operatorPending }));
}

/** The hex to tap again, once. */
export function takeOperatorReplay(): string | null {
  const hexId = appStore.get().operatorReplay;
  if (hexId === null) return null;
  appStore.update((s) => ({ ...s, operatorReplay: null }));
  return hexId;
}

// ─── The location dialog: one dialog, asked by one window at a time ───

/** A window of a card or a mission asks. (The menu asks through `openMenuWindow`, which replaces its own window.) */
export function pickLocation(pick: LocationPick) {
  appStore.update((s) => ({
    ...(s.menuWindow === 'location' ? leaveMenuWindow(s) : s),
    locationPick: pick,
    locationAnswer: null,
  }));
}

/** The dialog was left without a choice, or its asker went away. Only the asker's own dialog is closed. */
export function cancelLocationPick(asker: 'entity' | 'mission') {
  appStore.update((s) => (s.locationPick?.asker === asker ? { ...s, locationPick: null, locationDraft: null } : s));
}

/** The dialog closes. With a result it goes to the asker, without one (cancel) nothing is handed over. */
export function answerLocation(result: LocationResult | null) {
  appStore.update((s) => {
    if (!s.locationPick) return s;
    const answer = result ? { asker: s.locationPick.asker, result } : null;
    const closed = s.locationPick.asker === 'hexmenu' ? leaveMenuWindow(s) : { ...s, locationPick: null, locationDraft: null };
    return { ...closed, locationAnswer: answer };
  });
}

/** The answer meant for `asker`, once: null if there is none for it. */
export function takeLocationAnswer(asker: LocationAsker): LocationResult | null {
  const answer = appStore.get().locationAnswer;
  if (answer?.asker !== asker) return null;
  appStore.update((s) => ({ ...s, locationAnswer: null }));
  return answer.result;
}

/** The route the dialog shows just now; the map draws it. */
export function setLocationDraft(draft: Draft) {
  appStore.update((s) => ({ ...s, locationDraft: draft }));
}

// ─── The first start ─────────────────────────────────────────────

/** The question before the splash: `null` closes it. A new step clears the error. */
export function setFirstStart(step: FirstStart['step'] | null) {
  appStore.update((s) => ({ ...s, firstStart: step ? { step, error: null } : null }));
}

/** Why the key just entered was rejected (or a new one could not be saved); `null` once the person moved on. */
export function setFirstStartError(error: FirstStart['error']) {
  appStore.update((s) => (s.firstStart && s.firstStart.error !== error ? { ...s, firstStart: { ...s.firstStart, error } } : s));
}

// ─── The record the details panel shows ──────────────────────────

let openNonce = 0;

/** Asks the map to show a record: select it (or, `temporary`, show it with a marker of its own) and fly to it if `fly`. EntityLayer acts on it once. */
export function openRecord(record: ListingRecord | MissionRecord, how: { fly: boolean; temporary: boolean }) {
  appStore.update((s) => ({ ...s, openRequest: { record, fly: how.fly, temporary: how.temporary, nonce: ++openNonce } }));
}

/** A row of the profile: the same path as a click on the record's pin, and the camera goes there. */
export function openRecordById(recordId: string) {
  const { listings, missions } = appStore.get();
  const record = listings[recordId] ?? missions[recordId];
  if (record) openRecord(record, { fly: true, temporary: false });
}

/** Selects a record by id (null: none) and drops a temporary one. The panel shows it once the Store has it. */
export function selectRecord(recordId: string | null) {
  appStore.update((s) => ({ ...s, selectedId: recordId, temporaryRecord: null }));
}

/** A pin click, a deep link or a row of the profile: selects the record only if the Store knows it. Returns whether it did. */
export function selectKnownRecord(recordId: string): boolean {
  const { listings, missions } = appStore.get();
  const known = !!(listings[recordId] ?? missions[recordId]);
  selectRecord(known ? recordId : null);
  return known;
}

/** Shows a record that is not part of the drawn set. */
export function showTemporary(record: ListingRecord | MissionRecord) {
  appStore.update((s) => ({ ...s, selectedId: null, temporaryRecord: record }));
}

/** The list that asked for the temporary record was closed. */
export function clearTemporary() {
  appStore.update((s) => (s.temporaryRecord === null ? s : { ...s, temporaryRecord: null }));
}

/** The details panel closes. */
export function closeSelection() {
  selectRecord(null);
}

export function openProfile() {
  appStore.update((s) => ({ ...s, profileOpen: true }));
}

export function closeProfile() {
  appStore.update((s) => ({ ...s, profileOpen: false }));
}

/** Only what the details panel can show — always the Store's current version of the selected id (null once it is gone, e.g. deleted or expired). */
export const selectedRecord = derived(appStore, (s): ListingRecord | MissionRecord | null =>
  s.selectedId ? (s.listings[s.selectedId] ?? s.missions[s.selectedId] ?? null) : s.temporaryRecord
);

/**
 * The listings and missions the map shows. LISTINGS: the own listings and the ones found, no missions. LIVE chosen or
 * a ride running: the own listings, no missions. Otherwise: the own listings and all missions. What is open stays.
 */
export function mapRecords(s: AppState): Array<ListingRecord | MissionRecord> {
  const riding = s.menuOnMap.live || !!s.live || !!s.liveStart;
  const found = s.menuOnMap.listings && !riding;
  const open = (r: ListingRecord | MissionRecord) => r.id === s.selectedId;

  return [
    ...Object.values(s.listings).filter((l) => found || l.author === s.ownPubkey || open(l)),
    ...Object.values(s.missions).filter((m) => (!found && !riding) || open(m)),
  ];
}

/** The caller's own records, newest first (for the profile panel). */
export const ownListings = derived(appStore, (s) =>
  Object.values(s.listings)
    .filter((l) => l.author === s.ownPubkey)
    .sort((a, b) => b.createdAt - a.createdAt)
);

export const ownMissions = derived(appStore, (s) =>
  Object.values(s.missions)
    .filter((m) => m.author === s.ownPubkey)
    .sort((a, b) => b.createdAt - a.createdAt)
);

// ─── What the menu tells the map and the menu ────────────────────

/** The mode chosen in the menu, and the location that is chosen or still being picked: the map draws it. */
export function setMenuOnMap(menu: MenuOnMap) {
  appStore.update((s) => ({ ...s, menuOnMap: menu }));
}

/** The menu has opened the route dialog again after a "Search Again". */
export function finishRepick() {
  appStore.update((s) => (s.repick ? { ...s, repick: false } : s));
}
