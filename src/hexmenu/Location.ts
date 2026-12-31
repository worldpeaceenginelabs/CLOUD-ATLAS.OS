// hexmenu/Location.ts
//
// Everything the Location dialog decides. Location.svelte only shows what `view` describes and passes the
// clicks and the typing on to the controller made here.
//
// A location is a point, a route (pickup and drop) or an area. A route is chosen in steps: the pickup (where the
// rider stands), the drop, the preview. What differs from one use of the dialog to another (LIVE has a limit for the
// pickup; without a rule the pickup may be anywhere) comes in as `pickup`.

import { readable, writable, type Readable } from 'svelte/store';
import { globe, location as deviceLocation } from '../cesium/api';
import type { MissionLocation } from '../orchestrator/appStore';
import { autocomplete, reverse, formatShortAddress, type NominatimResult } from '../services/nominatimService';

type Point = { latitude: number; longitude: number };
export type LocalCoords = { longitude: number; latitude: number };
export type LocalBox = { west: number; south: number; east: number; north: number };
/** A circle on the ground around a point; radius in meters. */
export type Circle = { longitude: number; latitude: number; radius: number };

/** The route as the dialog has it just now: the pickup alone before a drop is chosen, and the circle while the pickup is placed. */
export interface Draft {
  from: LocalCoords;
  to: LocalCoords | null;
  circle: Circle | null;
}

// ─── distances ────────────────────────────────────────────────────────

/** The straight-line distance between two points in meters. */
export function airDistance(a: Point, b: Point): number {
  const rad = Math.PI / 180;
  const dLat = (b.latitude - a.latitude) * rad;
  const dLon = (b.longitude - a.longitude) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** "800 m" (to 10 m), "1.2 km", "5 km", "12 km". */
export function distanceLabel(meters: number): string {
  if (meters < 1000) return `${Math.max(10, Math.round(meters / 10) * 10)} m`;
  const km = meters / 1000;
  return `${km < 10 ? km.toFixed(1).replace(/\.0$/, '') : Math.round(km)} km`;
}

// ─── the steps of a route ─────────────────────────────────────────────

/**
 * Where the dialog stands. `pickup`: placing the pickup. `picking`: choosing the drop (or the point, or the area).
 * `previewing`: what was chosen is shown. `locating` and `error` come before and instead of these.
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

/** What a tap on the Location hex does: `retry`: no position, look again; `none`: a driver has nothing to pick. */
export function canOpenLocation(positionNeeded: boolean, positionOk: boolean, deviceSource: boolean): 'open' | 'retry' | 'none' {
  if (!positionNeeded) return 'open';
  if (!positionOk) return 'retry';
  return deviceSource ? 'none' : 'open';
}

/** How far the pickup may lie from the rider, what the dialog asks and says about it, and the check itself. */
export interface PickupRule {
  /** Meters around the rider's position: the circle on the map. */
  radius: number;
  question: string;
  tooFar: string;
  allowed(live: Point, pickup: Point): boolean;
}

// ─── what the dialog shows ────────────────────────────────────────────

export type ButtonId = 'usePickup' | 'useDrop' | 'movePickup' | 'moveDrop' | 'confirm' | 'back' | 'close';

export interface CardView {
  label: string;
  loading: boolean;
  address: string;
  /** An area is marked with a dashed square instead of a point. */
  area?: boolean;
}

// A point without an address (open sea, no answer) still needs a line.
const pointCard = (label: string, address: string, loading: boolean): CardView => ({
  label,
  loading,
  address: address || 'Point on the map'
});

/** An area shows its measurements: width × height. */
function areaCard({ west, south, east, north }: LocalBox): CardView {
  const middle = (south + north) / 2;
  const width = airDistance({ latitude: middle, longitude: west }, { latitude: middle, longitude: east });
  const height = airDistance({ latitude: south, longitude: west }, { latitude: north, longitude: west });
  return { label: 'Area', loading: false, address: `${distanceLabel(width)} × ${distanceLabel(height)}`, area: true };
}

/** The card of a stored location; the address of a point follows once it is looked up. */
export function selectedCard(location: MissionLocation): Readable<CardView> {
  if (location.kind === 'area') return readable(areaCard(location));
  return readable(pointCard('Point', '', true), (set) => {
    reverse(location.latitude, location.longitude)
      .then((result) => set(pointCard('Point', result ? formatShortAddress(result) : '', false)))
      .catch(() => set(pointCard('Point', '', false)));
  });
}

/** The two cards of a stored route; the addresses follow once they are looked up. */
export function selectedRouteCards(from: Point, to: Point): Readable<CardView[]> {
  const address = (point: Point) =>
    reverse(point.latitude, point.longitude)
      .then((result) => (result ? formatShortAddress(result) : ''))
      .catch(() => '');

  return readable([pointCard('From', '', true), pointCard('To', '', true)], (set) => {
    void Promise.all([address(from), address(to)]).then(([start, end]) =>
      set([pointCard('From', start, false), pointCard('To', end, false)]),
    );
  });
}

export interface SearchView {
  query: string;
  suggestions: string[];
  loading: boolean;
  /** The list of suggestions is open. */
  open: boolean;
  noResults: boolean;
  selected: number;
}

export interface LocationView {
  title: string;
  text: string;
  /** The text is an error. */
  error: boolean;
  search: SearchView | null;
  cards: CardView[];
  distance: string | null;
  buttons: { id: ButtonId; label: string; primary: boolean }[];
  notice: string;
}

export type LocationResult =
  | { geometry: 'point'; point: Point }
  | { geometry: 'route'; from: Point; to: Point }
  | { geometry: 'area'; area: LocalBox };

export interface LocationOptions {
  geometry: 'point' | 'route' | 'area';
  /** A route or a point as it was last confirmed (`initialFrom` is the point): the dialog opens showing it. */
  initialFrom: LocalCoords | null;
  initialTo: LocalCoords | null;
  /** Without a rule the pickup may be anywhere. */
  pickup: PickupRule | null;
  blurSearch(): void;
  /** The map draws the route; the dialog only says what it is just now. */
  onDraft(draft: Draft): void;
  onConfirm(result: LocationResult): void;
  onCancel(): void;
}

const PICKUP_QUESTION = 'Is this where your trip starts? Check the pickup marker on the map.';
const DROP_QUESTION = 'Is this where you want to go? Check the drop marker on the map.';

/** How high the camera stands over the pickup or the drop while it is placed (meters). */
const VIEW_HEIGHT_M = 100;
/** The flight takes as long as that of the My location button. */
const FLIGHT_S = 1.5;

export function createLocation(options: LocationOptions) {
  const { geometry, pickup } = options;

  let status: RouteStep = 'locating';
  let errorMessage = '';

  let notice = '';
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;

  let fromCoords: LocalCoords | null = null;
  /** Where the GPS puts the rider: the middle of the circle the pickup may move in. */
  let gpsCoords: LocalCoords | null = null;
  /** The pickup or the drop as it was when "Move Pickup" or "Move Drop" began: what Cancel goes back to. */
  let before: { coords: LocalCoords; address: string } | null = null;
  let toCoords: LocalCoords | null = null;
  let areaBox: LocalBox | null = null;

  // Reverse-geocoded labels of the points. A search result brings its own; a tap on the globe leaves them blank and
  // they are looked up, once for each point, when the preview shows them.
  let fromAddress = '';
  let toAddress = '';
  let fromLoading = false;
  let toLoading = false;
  let fromRequestId = 0;
  let toRequestId = 0;
  let fromLookedUp: LocalCoords | null = null;
  let toLookedUp: LocalCoords | null = null;

  let query = '';
  let suggestions: NominatimResult[] = [];
  let searchLoading = false;
  let showDropdown = false;
  let selectedIndex = -1;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;

  // A route starts where the person is: held while this dialog is open. The position is already there when the menu
  // opened it (the shared watch runs).
  let releasePosition: (() => void) | null = null;
  let stopped = false;

  // ── the description of what is on screen ──

  function describe(): LocationView {
    const route = geometry === 'route';
    const title = !route ? 'LOCATION' : status === 'picking' ? 'DROP' : status === 'previewing' || status === 'error' ? 'ROUTE' : 'PICKUP';

    let text = '';
    if (status === 'locating') text = 'Determining your location…';
    else if (status === 'error') text = errorMessage;
    else if (status === 'pickup') text = pickup?.question ?? PICKUP_QUESTION;
    else if (status === 'picking') {
      text =
        route && toCoords
          ? DROP_QUESTION
          : geometry === 'point'
            ? 'Select a location on the globe or search for an address.'
            : geometry === 'area'
              ? 'Drag to select an area on the globe.'
              : 'Select the destination point on the globe or search for an address.';
    }

    const open = showDropdown && suggestions.length > 0;
    const search: SearchView | null =
      status === 'picking' && geometry !== 'area'
        ? {
            query,
            suggestions: suggestions.map(formatShortAddress),
            loading: searchLoading,
            open,
            noResults: !open && showDropdown && query.trim().length >= 2 && !searchLoading,
            selected: selectedIndex
          }
        : null;

    const cards: CardView[] = [];
    let distance: string | null = null;
    if (status === 'previewing' && geometry === 'area') {
      if (areaBox) cards.push(areaCard(areaBox));
    } else if (status === 'previewing') {
      if (fromCoords) cards.push(pointCard(route ? 'From' : 'Point', fromAddress, fromLoading));
      if (route && toCoords) cards.push(pointCard('To', toAddress, toLoading));
      if (route && fromCoords && toCoords) distance = `Ride ${distanceLabel(airDistance(fromCoords, toCoords))}`;
    }

    const buttons: LocationView['buttons'] = [];
    if (status === 'pickup') {
      buttons.push({ id: 'usePickup', label: 'Use this pickup', primary: true }, { id: 'back', label: 'Cancel', primary: false });
    } else if (status === 'previewing') {
      buttons.push({
        id: 'confirm',
        label: geometry === 'point' ? 'Use this location' : geometry === 'area' ? 'Use this area' : 'Use this route',
        primary: true
      });
      if (route) {
        buttons.push({ id: 'movePickup', label: 'Move Pickup', primary: false }, { id: 'moveDrop', label: 'Move Drop', primary: false });
      }
    } else if (status === 'error') {
      buttons.push({ id: 'close', label: 'Close', primary: false });
    } else if (status === 'picking') {
      if (toCoords) buttons.push({ id: 'useDrop', label: 'Use this drop', primary: true });
      buttons.push({ id: 'back', label: 'Cancel', primary: false });
    }

    return { title, text, error: status === 'error', search, cards, distance, buttons, notice };
  }

  const view = writable<LocationView>(describe());

  /** A step of the dialog is done: show it, and look up what the preview needs. */
  function commit(): void {
    if (stopped) return;
    view.set(describe());
    queueMicrotask(fillAddresses);
  }

  function showNotice(text: string): void {
    notice = text;
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => {
      notice = '';
      commit();
    }, 3000);
  }

  function requireZoom(): void {
    showNotice('Zoom in closer to pick a precise location.');
    commit();
  }

  // ── addresses ──

  async function loadAddress(coords: LocalCoords, target: 'from' | 'to'): Promise<void> {
    const requestId = target === 'from' ? ++fromRequestId : ++toRequestId;

    if (target === 'from') {
      fromLoading = true;
      fromLookedUp = coords;
    } else {
      toLoading = true;
      toLookedUp = coords;
    }
    commit();

    try {
      const result = await reverse(coords.latitude, coords.longitude);
      const label = result ? formatShortAddress(result) : '';

      // A newer pick may have started (and possibly already resolved)
      // while this request was in flight — don't overwrite it with a
      // stale result.
      if (target === 'from' && requestId !== fromRequestId) return;
      if (target === 'to' && requestId !== toRequestId) return;

      if (target === 'from') fromAddress = label;
      else toAddress = label;
    } catch {
      if (target === 'from' && requestId === fromRequestId) fromAddress = '';
      if (target === 'to' && requestId === toRequestId) toAddress = '';
    } finally {
      if (target === 'from' && requestId === fromRequestId) fromLoading = false;
      if (target === 'to' && requestId === toRequestId) toLoading = false;
      commit();
    }
  }

  /** The preview shows the address of each point: the ones a search result did not bring are looked up, once. */
  function fillAddresses(): void {
    if (stopped || status !== 'previewing') return;
    if (fromCoords && !fromAddress && fromLookedUp !== fromCoords) void loadAddress(fromCoords, 'from');
    if (geometry === 'route' && toCoords && !toAddress && toLookedUp !== toCoords) void loadAddress(toCoords, 'to');
  }

  // ── the map ──

  function clearArea(): void {
    // No-op if no area picker was ever enabled (point/route geometry) —
    // globe.pick.area.clear() is safe to call regardless, same as
    // globe.pick.clear() already is for point/route.
    globe.pick.area.clear();
    areaBox = null;
  }

  /** Tells the map the route as it is just now (before the drop is chosen: only the pickup), with the circle while the pickup is being moved. */
  function showRoute(): void {
    if (!fromCoords) return;
    options.onDraft({
      from: fromCoords,
      to: toCoords,
      circle: status === 'pickup' && gpsCoords && pickup ? { ...gpsCoords, radius: pickup.radius } : null
    });
  }

  function flyOver(point: LocalCoords): void {
    void globe.camera.flyTo({ ...point, height: VIEW_HEIGHT_M }, { duration: FLIGHT_S });
  }

  const stepContext = () => ({ hasDrop: !!toCoords, fromPreview: !!before });

  /** Sets the step and shows the route; the preview shows the whole route. */
  function goTo(next: RouteStep): void {
    status = next;
    showRoute();
    if (next === 'previewing' && fromCoords && toCoords) {
      void globe.route.flyTo(fromCoords, toCoords, { duration: FLIGHT_S });
    }
  }

  // ── the pickup ──

  /** Whether the rule lets the pickup lie there; if not, the rider is told. */
  function checkPickup(coords: LocalCoords): boolean {
    if (!pickup) return true;
    if (gpsCoords && pickup.allowed(gpsCoords, coords)) return true;
    showNotice(pickup.tooFar);
    return false;
  }

  function movePickup(coords: LocalCoords): void {
    if (!checkPickup(coords)) return;
    fromCoords = coords;
    fromAddress = '';
    fromLoading = false;
    fromRequestId++;
    showRoute();
  }

  async function readPosition(): Promise<LocalCoords> {
    const fix = deviceLocation.position.latest() ?? (await deviceLocation.position.waitForFix());
    gpsCoords = { latitude: fix.lat, longitude: fix.lon };
    return gpsCoords;
  }

  /**
   * The pickup step: the position is read afresh, the camera goes over the rider and the circle shows where the pickup
   * may be. The pickup is the one the dialog has, or the rider's position the first time.
   */
  async function placePickup(): Promise<void> {
    const gps = await readPosition();
    fromCoords = fromCoords ?? gps;
    status = nextRouteStep(status, 'movePickup', stepContext());
    flyOver(gps);
    showRoute();
    commit();
  }

  /** "Move Pickup" in the preview: the pickup as it is stays what Cancel goes back to. */
  function movePickupAgain(): void {
    if (fromCoords) before = { coords: fromCoords, address: fromAddress };
    void placePickup();
  }

  /** The pickup is settled: on to the drop, or back to the preview if there already is one. */
  function usePickup(): void {
    if (!fromCoords || !checkPickup(fromCoords)) return;
    before = null;
    goTo(nextRouteStep(status, 'pickupUsed', stepContext()));
  }

  // ── the drop ──

  /** A tapped or searched drop is only proposed: the route shows it, "Use this drop" takes it. */
  function proposeDrop(coords: LocalCoords): void {
    toCoords = coords;
    toAddress = '';
    toLoading = false;
    toRequestId++;
    showRoute();
  }

  function useDrop(): void {
    before = null;
    goTo(nextRouteStep(status, 'dropUsed', stepContext()));
  }

  /** "Move Drop": the drop that is there stays until a new one is used; the camera goes over it. */
  function moveDrop(): void {
    if (!toCoords) return;
    before = { coords: toCoords, address: toAddress };
    status = nextRouteStep(status, 'moveDrop', stepContext());
    flyOver(toCoords);
  }

  // ── picking on the globe ──

  function applyPick(coords: LocalCoords | null): void {
    if (!coords) return;

    if (geometry === 'route') {
      // The tap's own marker would lie on the point the route draws.
      globe.pick.clear();
      if (status === 'pickup') movePickup(coords);
      else if (status === 'picking') proposeDrop(coords);
      return;
    }

    if (geometry === 'point') {
      fromCoords = coords;
      // Clear the previous pick's label so the preview looks up the new
      // point instead of leaving it stale — a search result applies its
      // own label right after this runs.
      fromAddress = '';
      fromLoading = false;
      status = 'previewing';
    }
  }

  function onPick(coords: LocalCoords | null): void {
    applyPick(coords);
    commit();
  }

  function handleAreaSelect(box: LocalBox): void {
    areaBox = box;
    status = 'previewing';
    commit();
  }

  // ── leaving ──

  function confirm(): void {
    if (geometry === 'area') {
      if (!areaBox) return;

      // Keep the drawn rectangle. Same treatment as point/route below:
      // the Location hex is now green, HexMenu (or whichever parent
      // mounted this) owns clearing it when the workflow is reset.
      globe.pick.area.disable();
      options.onConfirm({ geometry: 'area', area: { ...areaBox } });
      return;
    }

    if (geometry === 'point') {
      if (!fromCoords) return;

      // Keep the picker preview. The Location hex is now green,
      // and HexMenu owns clearing it when the workflow is reset.
      globe.pick.disable();
      options.onConfirm({ geometry: 'point', point: { latitude: fromCoords.latitude, longitude: fromCoords.longitude } });
      return;
    }

    if (!fromCoords || !toCoords) return;
    // The rider may have moved since the pickup was set: the rule is asked again, with the newest position.
    const fix = deviceLocation.position.latest();
    if (fix) gpsCoords = { latitude: fix.lat, longitude: fix.lon };
    if (!checkPickup(fromCoords)) return;

    globe.pick.disable();
    options.onConfirm({
      geometry: 'route',
      from: { latitude: fromCoords.latitude, longitude: fromCoords.longitude },
      to: { latitude: toCoords.latitude, longitude: toCoords.longitude }
    });
  }

  function cancel(): void {
    clearArea();
    // A chosen point stays on the map as it was; whatever else was tapped goes.
    if (geometry === 'point' && options.initialFrom) globe.pick.select(options.initialFrom);
    else globe.pick.clear();
    globe.pick.disable();
    // No-op for point/route, same reasoning as clearPreview()'s
    // globe.pick.area.clear() above.
    globe.pick.area.disable();
    options.onCancel();
  }

  /** Cancel: what was proposed goes, what was there before comes back (the first drop has nothing before it). */
  function discardProposal(): void {
    if (status === 'pickup' && before) {
      fromCoords = before.coords;
      fromAddress = before.address;
      fromLoading = false;
      fromRequestId++;
    } else if (status === 'picking') {
      toCoords = before?.coords ?? null;
      toAddress = before?.address ?? '';
      toLoading = false;
      toRequestId++;
    }
    before = null;
  }

  /** Cancel and the close button: one step back, and where there is none the dialog closes. */
  function back(): void {
    if (geometry !== 'route') return cancel();
    const next = nextRouteStep(status, 'back', stepContext());
    if (next === status) return cancel();
    discardProposal();
    if (next === 'pickup') void placePickup();
    else goTo(next);
  }

  /** A button of the dialog was tapped. */
  function press(id: ButtonId): void {
    if (id === 'usePickup') usePickup();
    else if (id === 'useDrop') useDrop();
    else if (id === 'movePickup') movePickupAgain();
    else if (id === 'moveDrop') moveDrop();
    else if (id === 'confirm') confirm();
    else if (id === 'back') back();
    else cancel();
    commit();
  }

  // ── address search (picking phase only; 'area' has no address concept) ──

  function setQuery(value: string): void {
    query = value;
    selectedIndex = -1;
    if (debounceTimer) clearTimeout(debounceTimer);

    if (query.trim().length < 2) {
      suggestions = [];
      showDropdown = false;
      commit();
      return;
    }

    searchLoading = true;
    showDropdown = true;
    commit();

    debounceTimer = setTimeout(async () => {
      try {
        suggestions = await autocomplete(query);
      } catch {
        suggestions = [];
      } finally {
        searchLoading = false;
        commit();
      }
    }, 400);
  }

  function chooseSuggestion(index: number): void {
    const result = suggestions[index];
    if (!result) return;

    const coords: LocalCoords = {
      longitude: parseFloat(result.lon),
      latitude: parseFloat(result.lat)
    };

    // fromCoords is only already set here if this is a route's "to" pick
    // (its "from" comes from GPS before picking even starts) — same
    // branch the pick itself uses to tell the two apart. Captured
    // before pick.select() below, which is what actually assigns
    // fromCoords/toCoords.
    const isFromPick = !fromCoords;

    query = '';
    suggestions = [];
    showDropdown = false;
    selectedIndex = -1;
    options.blurSearch();

    if (geometry === 'route') flyOver(coords);
    else globe.camera.flyTo({ longitude: coords.longitude, latitude: coords.latitude });
    // Draws the same marker a click would and runs it through onPick via
    // the callback passed to globe.pick.enable() in start() — no separate
    // point/route branching needed here. The pick clears the labels as
    // part of that, so the label below is set afterward, overwriting the
    // clear rather than being overwritten by it.
    globe.pick.select(coords);

    if (isFromPick) fromAddress = formatShortAddress(result);
    else toAddress = formatShortAddress(result);
    commit();
  }

  function searchKey(e: KeyboardEvent): void {
    if (!showDropdown || suggestions.length === 0) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      selectedIndex = Math.min(selectedIndex + 1, suggestions.length - 1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      selectedIndex = Math.max(selectedIndex - 1, 0);
    } else if (e.key === 'Enter' && selectedIndex >= 0) {
      e.preventDefault();
      chooseSuggestion(selectedIndex);
      return;
    } else if (e.key === 'Escape') {
      showDropdown = false;
      selectedIndex = -1;
    }
    commit();
  }

  function searchFocus(): void {
    if (suggestions.length > 0) {
      showDropdown = true;
      commit();
    }
  }

  function searchBlur(): void {
    // Delay so a click on a suggestion fires before the dropdown hides.
    setTimeout(() => {
      showDropdown = false;
      selectedIndex = -1;
      commit();
    }, 200);
  }

  // ── start and end ──

  async function start(): Promise<void> {
    try {
      if (geometry === 'route') {
        releasePosition = deviceLocation.position.retain();
        fromCoords = options.initialFrom;
        toCoords = options.initialTo;
        // A route that is already there opens as a whole; a new one starts with the pickup.
        if (fromCoords && toCoords) {
          await readPosition();
          goTo('previewing');
        } else {
          await placePickup();
        }
      } else {
        status = 'picking';
      }

      if (geometry === 'area') {
        globe.pick.area.enable(handleAreaSelect, undefined, requireZoom);
      } else {
        globe.pick.enable(onPick, requireZoom);
        // A point that is already there is taken like a tap on it: marker and card.
        if (geometry === 'point' && options.initialFrom) {
          globe.camera.flyTo(options.initialFrom);
          globe.pick.select(options.initialFrom);
        }
      }
    } catch (err) {
      status = 'error';
      errorMessage = (err as Error).message;
    }
    commit();
  }

  function stop(): void {
    stopped = true;
    releasePosition?.();
    // Do not clear the picker here. After a successful confirm,
    // HexMenu owns the confirmed location and clears the preview
    // when that workflow state is reset.
    clearArea();
    globe.pick.disable();
    globe.pick.area.disable();
    if (noticeTimer) clearTimeout(noticeTimer);
    if (debounceTimer) clearTimeout(debounceTimer);
  }

  const readable: Readable<LocationView> = { subscribe: view.subscribe };
  return { view: readable, start, stop, press, setQuery, searchKey, searchFocus, searchBlur, chooseSuggestion };
}
