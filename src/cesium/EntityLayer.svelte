<script lang="ts">
  // cesium/EntityLayer.svelte
  // -----------------------------------------------------------------------
  // The Cesium-side half of "click a pin, see its details". Orchestrator
  // never talks to Cesium — it only writes the Store. This component is
  // the other end of that boundary: it reads the same Store, keeps Cesium
  // entities in sync with whatever has a location in it, and turns a
  // click on one of them into a Store write (the selected record).
  //
  //   Cesium entity click → cesium/api.ts (pick.entity) → entity id
  //     → selectKnownRecord() → EntityDetails.svelte (shown by OverlayLayer)
  //
  // EntityDetails.svelte is the single, universal viewer for every record
  // kind (Listing/Mission) — including Mission's owner-only Edit,
  // which happens inline inside that same panel now. Creating a *new*
  // Mission is a different flow entirely (missions/SwarmGovernance.svelte,
  // Mission 2 in the HexMenu flow) and never runs through this component.
  //
  // It draws no windows: the details and the profile panel are components
  // of the OverlayLayer that read the selection from the Store. It knows only
  // Cesium concepts (entities, picking, coordinates) plus the shape of a
  // Store record — never LIVE/LISTING/Mission business logic, and it never
  // calls into Orchestrator.ts or Nostr.
  //
  // The device's own location rings are drawn here; they follow the GPS. The
  // position is asked for once no tour is open, so the permission question does
  // not interrupt the first-run tour. A click on the rings is not a record: it opens the
  // profile panel (openProfile).
  //
  // A request to show a record (`$appStore.openRequest`: a list row, a profile
  // row, a link, something just published) is acted on once: select it, or
  // show it with a marker of its own, and fly to it.
  //
  // Which records are on the map is `mapRecords` (appStore.ts). The location
  // chosen in the menu has its pin here too.
  //
  // While the details of a listing with a route are open, its destination and
  // a dashed line to it are drawn, and the camera shows the whole route.
  //
  // An area mission is a pin in the middle of its area; the area itself is
  // drawn while the details of that mission are open.
  //
  // Mount once, alongside <Cesium /> (after it, so the viewer exists by
  // the time this tries to place entities — though placement/picking both
  // retry quietly either way if the viewer isn't ready yet):
  //
  //   <Cesium />
  //   <EntityLayer />
  // -----------------------------------------------------------------------

  import { onMount, onDestroy } from 'svelte';
  import { camera, entity, pick, location, locationRings, route } from './api';
  import type { LocationRings, PinLook, PinPlace, RoutePreview } from './api';
  import { routeOf } from '../orchestrator/SharedValidationRules';
  import {
    appStore, mapRecords, selectedRecord, selectRecord, selectKnownRecord, showTemporary, clearTemporary, openProfile,
    type AppState, type ListingRecord, type MissionRecord, type MenuOnMap,
  } from '../orchestrator/appStore';
  import { waitForGlobeLoaded } from './viewer';

  /** What is drawn as a pin here. A LIVE ride is drawn by LiveLayer.svelte. */
  type EntityRecord = ListingRecord | MissionRecord;

  const activeMarkers = new Map<string, string>(); // record id -> the look and location its Cesium entity was drawn from

  /** The record of the marker that lives as long as its panel (`$appStore.temporaryRecord`), and the id of that marker. */
  let temporaryMarker: { record: EntityRecord | null; id: string | null } = { record: null, id: null };
  /** The newest OpenRequest already acted on — a request stays in the Store, it must only act once. */
  let handledNonce = 0;

  $: handleOpenRequest($appStore.openRequest);

  // The marker of a temporary record follows the Store: drawn when one is shown, removed when it goes.
  $: if (globeReady) syncTemporaryMarker($appStore.temporaryRecord);

  let globeReady = false;

  // The route of the listing the details show, for as long as they are open.
  let routeShown: { key: string; preview: RoutePreview } | null = null;
  $: if (globeReady) syncRoute($selectedRecord);

  function removeRoute() {
    try {
      routeShown?.preview.remove();
    } catch {
      // Cesium viewer already gone.
    }

    routeShown = null;
  }

  // The area of the mission the details show, for as long as they are open.
  let areaShown: { key: string; id: string } | null = null;
  $: if (globeReady) syncArea($selectedRecord);

  function removeArea() {
    try {
      if (areaShown) entity.remove(areaShown.id);
    } catch {
      // Cesium viewer already gone.
    }

    areaShown = null;
  }

  function syncArea(record: EntityRecord | null) {
    const area = record?.kind === 'mission' && record.location.kind === 'area' ? record.location : null;
    const key = record && area ? JSON.stringify([record.id, area]) : null;

    if ((areaShown?.key ?? null) === key) return;

    removeArea();
    if (!record || !area || key === null) return;

    const id = `area:${record.id}`;

    try {
      entity.add(id, lookOf(record, $appStore.ownPubkey), area);
      areaShown = { key, id };
    } catch {
      // Cesium viewer not mounted yet.
    }
  }

  /** The start has its pin already: only the destination and the line are added. */
  function syncRoute(record: EntityRecord | null) {
    const ends = record?.kind === 'listing' ? routeOf(record.content.location) : null;
    const key = record && ends ? `${record.id}:${record.uid}` : null;

    if ((routeShown?.key ?? null) === key) return;

    removeRoute();
    if (!ends || key === null) return;

    try {
      routeShown = { key, preview: route.preview(ends.from, ends.to, { startPoint: false }) };
      flyRoute(ends);
    } catch {
      // Cesium viewer not mounted yet.
    }
  }

  function flyRoute(ends: NonNullable<ReturnType<typeof routeOf>>) {
    Promise.resolve(route.flyTo(ends.from, ends.to, { duration: 1.5 })).catch(() => {});
  }

  function removeTemporaryMarker() {
    if (temporaryMarker.id) {
      try {
        entity.remove(temporaryMarker.id);
      } catch {
        // Cesium viewer already gone.
      }
    }

    temporaryMarker = { record: null, id: null };
  }

  /** Does something only when the temporary record is another one than the marker was made for: the Store emits on every change. */
  function syncTemporaryMarker(record: EntityRecord | null) {
    if (record === temporaryMarker.record) return;

    removeTemporaryMarker();

    if (!record || !hasRenderableLocation(record)) {
      temporaryMarker = { record, id: null };
      return;
    }

    const id = `temp:${record.id}`;

    try {
      entity.add(id, lookOf(record, $appStore.ownPubkey), toLatLon(record)!);
      temporaryMarker = { record, id };
    } catch {
      temporaryMarker = { record, id: null };
    }
  }

  /** Brings the camera to a record: an area mission to its bounds, a route to the whole of it, everything else to its point. A record without a place stays where the camera is. */
  function flyToRecord(record: ListingRecord | MissionRecord) {
    try {
      if (record.kind === 'mission' && record.location.kind === 'area') {
        const { west, south, east, north } = record.location;

        Promise.resolve(camera.flyToRectangle({ west, south, east, north })).catch(() => {});
        return;
      }

      const ends = record.kind === 'listing' ? routeOf(record.content.location) : null;

      if (ends) {
        flyRoute(ends);
        return;
      }

      const point = toLatLon(record);

      if (!point) return;

      Promise.resolve(
        camera.flyTo(
          { longitude: point.longitude, latitude: point.latitude, height: 5000 },
          { duration: 1.5 }
        )
      ).catch(() => {});
    } catch {
      // Cesium viewer not mounted yet — nothing to fly.
    }
  }

  /**
   * Acts on a request to show a record (see OpenRequest in appStore.ts).
   * A request that is gone (null) means the list that made it was closed:
   * its temporary record and marker go with it.
   */
  function handleOpenRequest(request: AppState['openRequest']) {
    if (!request) {
      clearTemporary();
      return;
    }

    if (request.nonce === handledNonce) return;

    handledNonce = request.nonce;

    if (request.temporary) showTemporary(request.record);
    else selectRecord(request.record.id);

    if (request.fly) flyToRecord(request.record);
  }

  function lookOf(record: EntityRecord, ownPubkey: string | null): PinLook {
    const own = record.author === ownPubkey;
    if (record.kind === 'mission') return own ? 'ownMission' : 'foreignMission';
    return own ? 'ownListing' : 'foreignListing';
  }

  /** Where the pin of a record that has a location goes: its point, or the middle of its area. */
  function toLatLon(
    record: EntityRecord
  ): { latitude: number; longitude: number } | null {
    if (record.kind !== 'mission') return record.location;
    if (record.location.kind === 'point') return record.location;

    const { west, south, east, north } = record.location;
    // An area across the date line has its east west of its west.
    return { latitude: (south + north) / 2, longitude: (west + east + (east < west ? 360 : 0)) / 2 };
  }

  /** Missions always have a location, a listing may have none (e.g. an online one). */
  function hasRenderableLocation(record: EntityRecord): boolean {
    if (record.kind === 'mission') {
      return true;
    }

    return !!record.location;
  }

  function syncMarkers(state: AppState) {
    const wanted = new Map(mapRecords(state).filter(hasRenderableLocation).map((record) => [record.id, record]));
    const drawingOf = (record: EntityRecord) => JSON.stringify([lookOf(record, state.ownPubkey), record.location]);

    // Gone, hidden, or moved by an edit: the pin comes off (and a moved one is drawn again below).
    for (const [id, drawing] of activeMarkers) {
      const record = wanted.get(id);
      if (record && drawingOf(record) === drawing) continue;

      entity.remove(id);
      activeMarkers.delete(id);
    }

    for (const [id, record] of wanted) {
      if (activeMarkers.has(id)) {
        continue;
      }

      try {
        entity.add(id, lookOf(record, state.ownPubkey), toLatLon(record)!);
        activeMarkers.set(id, drawingOf(record));
      } catch {
        // Cesium viewer not mounted yet — retried on the next store change.
      }
    }
  }

  $: if (globeReady) syncMarkers($appStore);

  // ── The location chosen in the menu ───────────────────────────────
  const CHOSEN_ID = 'chosen-location';
  let chosenAt: string | null = null;

  function syncChosen(pin: MenuOnMap['pin']) {
    const at = pin ? JSON.stringify(pin) : null;
    if (at === chosenAt) return;

    try {
      entity.remove(CHOSEN_ID);
      if (pin) entity.add(CHOSEN_ID, 'chosen', pin);
      chosenAt = at;
    } catch {
      // Cesium viewer not mounted yet — retried on the next store change.
    }
  }

  $: if (globeReady) syncChosen($appStore.menuOnMap.pin);

  // ── The device's own location ─────────────────────────────────────
  const devicePosition = location.position;

  function enableEntityPicking() {
    try {
      pick.entity.enable((picked) => {
        // entity.add(id, ...) sets Cesium's own Entity.id to our record id
        // directly, so a PickedEntity wrapping that entity exposes the
        // same id — no separate lookup table needed.
        const recordId = (picked as unknown as { id?: string })?.id;

        if (!recordId) return;

        // The pulsing location rings open the profile instead of zooming in.
        if (recordId === OWN_RINGS_ID) {
          openProfile();
          return;
        }

        selectKnownRecord(recordId);
      });
    } catch {
      // Cesium viewer not mounted yet — try again shortly.
      setTimeout(enableEntityPicking, 500);
    }
  }

  const OWN_RINGS_ID = 'Your Location!';
  let ownRings: LocationRings | null = null;
  let releasePosition: (() => void) | null = null;
  let startFlightDone = false;

  $: if (!$appStore.tour && !releasePosition) releasePosition = devicePosition.retain();

  function showOwnRings(fix: { lat: number; lon: number }) {
    const state = { latitude: fix.lat, longitude: fix.lon, label: null, stale: false };
    if (ownRings) ownRings.update(state);
    else ownRings = locationRings.show(state, { id: OWN_RINGS_ID });
  }

  // Without a new fix the rings stay where they were.
  $: if (globeReady && $devicePosition.fix) showOwnRings($devicePosition.fix);

  // Once, with the first position. Not before the start has looked for a stored
  // LIVE session: after a restart in the middle of a ride the camera belongs to the route.
  $: if (globeReady && !startFlightDone && $appStore.liveRestored && $devicePosition.fix) {
    startFlightDone = true;
    if (!$appStore.live) {
      void camera.flyTo({ longitude: $devicePosition.fix.lon, latitude: $devicePosition.fix.lat, height: 10000000 }, { duration: 1.5 });
    }
  }

  onMount(async () => {
    await waitForGlobeLoaded();

    globeReady = true;
    syncMarkers($appStore);

    enableEntityPicking();
  });

  onDestroy(() => {
    pick.entity.disable();

    for (const id of activeMarkers.keys()) {
      entity.remove(id);
    }

    activeMarkers.clear();
    if (chosenAt) entity.remove(CHOSEN_ID);

    removeTemporaryMarker();
    removeRoute();
    removeArea();
    releasePosition?.();
    // The viewer may be gone already, and the rings with it.
    try {
      ownRings?.remove();
    } catch {
      // nothing left to remove
    }
  });
</script>
