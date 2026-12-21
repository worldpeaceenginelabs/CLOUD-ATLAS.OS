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
  // calls into Orchestrator.svelte or Nostr.
  //
  // The device's own location rings are drawn here, from the start of the app on;
  // they follow the GPS. A click on the rings is not a record: it opens the
  // profile panel (openProfile).
  //
  // `$appStore.deepLink` reuses this exact same "look the record up in the
  // Store and select it" mechanism rather than a second, parallel selection
  // path, across listings *and* missions alike. A request to show a record
  // (`$appStore.openRequest`: a list row, a profile row, something just
  // published) is acted on once: select it, or show it with a marker of its
  // own, and fly to it.
  //
  // Mount once, alongside <Cesium /> (after it, so the viewer exists by
  // the time this tries to place entities — though placement/picking both
  // retry quietly either way if the viewer isn't ready yet):
  //
  //   <Cesium />
  //   <EntityLayer />
  // -----------------------------------------------------------------------

  import * as Cesium from 'cesium';
  import { onMount, onDestroy } from 'svelte';
  import { camera, entity, pick, location, locationRings } from './api';
  import type { EntityOptions, LocationRings } from './api';
  import {
    appStore, selectRecord, selectKnownRecord, showTemporary, clearTemporary, openProfile,
    type AppState, type ListingRecord, type MissionRecord, type DeepLink,
  } from '../orchestrator/appStore';
  import { waitForGlobeLoaded } from './viewer';

  /** What is drawn as a pin here. A LIVE ride is drawn by LiveLayer.svelte. */
  type EntityRecord = ListingRecord | MissionRecord;

  const activeMarkers = new Map<string, string>(); // record id -> the location its Cesium entity was drawn from

  /** The record of the marker that lives as long as its panel (`$appStore.temporaryRecord`), and the id of that marker. */
  let temporaryMarker: { record: EntityRecord | null; id: string | null } = { record: null, id: null };
  /** The newest OpenRequest already acted on — a request stays in the Store, it must only act once. */
  let handledNonce = 0;

  $: handleOpenRequest($appStore.openRequest);

  // The marker of a temporary record follows the Store: drawn when one is shown, removed when it goes.
  $: if (globeReady) syncTemporaryMarker($appStore.temporaryRecord);

  // Deep-link resolution: keeps checking every time the Store changes
  // (a fresh discovery result, a fetch Orchestrator triggered for this
  // exact resource through `$appStore.deepLink`, ...) until the target
  // record shows up, then stops — `resolvedLink` also stops it from
  // reopening itself if the person closes the panel afterward.
  let resolvedLink: DeepLink | null = null;

  $: if ($appStore.deepLink && $appStore.deepLink !== resolvedLink) {
    const state = appStore.get();

    const link = $appStore.deepLink;
    const id = `${link.author}:${link.dTag}`;

    // The domain segment must agree with the record: `mission` only
    // matches a mission, any other domain only a listing of that domain.
    const match =
      link.domain === 'mission'
        ? state.missions[id]
        : state.listings[id]?.domain === link.domain
          ? state.listings[id]
          : undefined;

    if (match) {
      selectRecord(match.id);
      resolvedLink = link;
    }
  }

  let globeReady = false;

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
      entity.add(id, entityOptionsFor(record));
      temporaryMarker = { record, id };
    } catch {
      temporaryMarker = { record, id: null };
    }
  }

  /** Brings the camera to a record: an area mission to its bounds, everything else to its point. A record without a place stays where the camera is. */
  function flyToRecord(record: ListingRecord | MissionRecord) {
    try {
      if (record.kind === 'mission' && record.location.kind === 'area') {
        const { west, south, east, north } = record.location;

        Promise.resolve(camera.flyToRectangle({ west, south, east, north })).catch(() => {});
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

  function colorFor(record: EntityRecord): string {
    if (record.kind === 'mission') {
      return '#7e57c2';
    }

    return '#335bf4';
  }

  /** A representative lat/lon for entities whose location is always a single point — every kind except an Area mission. */
  function toLatLon(
    record: EntityRecord
  ): { latitude: number; longitude: number } | null {
    if (record.kind === 'mission') {
      return record.location.kind === 'point' ? record.location : null;
    }

    return record.location;
  }

  function entityOptionsFor(record: EntityRecord): EntityOptions {
    const color = Cesium.Color.fromCssColorString(colorFor(record));

    if (record.kind === 'mission' && record.location.kind === 'area') {
      const { west, south, east, north } = record.location;

      return {
        rectangle: {
          coordinates: Cesium.Rectangle.fromDegrees(west, south, east, north),
          material: color.withAlpha(0.25),
          outline: true,
          outlineColor: color,
        },
      };
    }

    const point = toLatLon(record)!;

    return {
      position: Cesium.Cartesian3.fromDegrees(
        point.longitude,
        point.latitude
      ),
      point: {
        pixelSize: record.kind === 'mission' ? 12 : 10,
        color,
        outlineColor: Cesium.Color.WHITE,
        outlineWidth: 1,
        heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
      },
    };
  }

  /** Missions always have a location, a listing may have none (e.g. an online one). */
  function hasRenderableLocation(record: EntityRecord): boolean {
    if (record.kind === 'mission') {
      return true;
    }

    return !!record.location;
  }

  function syncMarkers(state: AppState) {
    const wanted = new Map<string, EntityRecord>();

    for (const listing of Object.values(state.listings)) {
      if (listing.location) {
        wanted.set(listing.id, listing);
      }
    }

    for (const mission of Object.values(state.missions)) {
      wanted.set(mission.id, mission);
    }

    // Gone, or moved by an edit: the pin comes off (and a moved one is drawn again below).
    for (const [id, drawnAt] of activeMarkers) {
      const record = wanted.get(id);
      if (record && JSON.stringify(record.location) === drawnAt) continue;

      entity.remove(id);
      activeMarkers.delete(id);
    }

    for (const [id, record] of wanted) {
      if (activeMarkers.has(id)) {
        continue;
      }

      try {
        entity.add(id, entityOptionsFor(record));
        activeMarkers.set(id, JSON.stringify(record.location));
      } catch {
        // Cesium viewer not mounted yet — retried on the next store change.
      }
    }
  }

  $: if (globeReady) syncMarkers($appStore);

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
        if (
          recordId === OWN_RINGS_ID ||
          recordId === `${OWN_RINGS_ID}_outer` ||
          recordId === `${OWN_RINGS_ID}_inner`
        ) {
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
    releasePosition = devicePosition.retain();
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

    removeTemporaryMarker();
    releasePosition?.();
    // The viewer may be gone already, and the rings with it.
    try {
      ownRings?.remove();
    } catch {
      // nothing left to remove
    }
  });
</script>
