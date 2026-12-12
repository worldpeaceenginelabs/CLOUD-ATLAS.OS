<script lang="ts">
  // cesium/EntityLayer.svelte
  // -----------------------------------------------------------------------
  // The Cesium-side half of "click a pin, see its details". Orchestrator
  // never talks to Cesium — it only writes the Store. This component is
  // the other end of that boundary: it reads the same Store, keeps Cesium
  // entities in sync with whatever has a location in it, and turns a
  // click on one of them into a Store lookup + details popup.
  //
  //   Cesium entity click → cesium/api.ts (pick.entity) → entity id
  //     → Store lookup → EntityDetails.svelte
  //
  // EntityDetails.svelte is the single, universal viewer for every record
  // kind (Listing/Mission) — including Mission's owner-only Edit,
  // which happens inline inside that same panel now. Creating a *new*
  // Mission is a different flow entirely (missions/SwarmGovernance.svelte,
  // Mission 2 in the HexMenu flow) and never runs through this component.
  //
  // It knows only Cesium concepts (entities, picking, coordinates) plus
  // the shape of a Store record — never LIVE/LISTING/Mission business
  // logic, and it never calls into Orchestrator.svelte directly. The two
  // exceptions are strictly one-directional pass-throughs: EntityDetails'
  // owner-only Delete button dispatches a `delete` event, and its Mission
  // Edit/Save dispatches `submit` — both simply re-dispatched upward for
  // this component's own parent to turn into Orchestrator's
  // `deleteRequest`/`missionSubmit` props. This component never calls
  // Orchestrator or Nostr itself.
  //
  // A click on the device's own location rings is not a record: it opens the
  // profile panel (profile/ProfilePanel.svelte), which this component hosts
  // next to EntityDetails. It is fed from the Store (own records, key import
  // state) and only re-dispatches `importKey` upward — App.svelte turns that
  // into Orchestrator's `importKeyRequest` prop, like `delete`/`missionSubmit`.
  //
  // `deepLink` (set by App.svelte from the current URL) reuses this exact
  // same "look the record up in the Store and select it" mechanism — see
  // selectRecordById below — rather than a second, parallel selection
  // path, across listings *and* missions alike.
  //
  // Mount once, alongside <Cesium /> (after it, so the viewer exists by
  // the time this tries to place entities — though placement/picking both
  // retry quietly either way if the viewer isn't ready yet):
  //
  //   <Cesium />
  //   <EntityLayer {deepLink} on:delete={handleDeleteRequest} on:missionSubmit={handleMissionSubmit} />
  // -----------------------------------------------------------------------

  import * as Cesium from 'cesium';
  import { onMount, onDestroy, createEventDispatcher } from 'svelte';
  import { camera, entity, pick, location, route, liveMarker as liveMarkerApi } from './api';
  import type { EntityOptions, RoutePreview, LiveMarker, LiveMarkerOptions } from './api';
  import { appStore, type AppState, type EntityRecord, type LiveRecord, type ListingRecord, type MissionRecord, type DeepLink } from '../orchestrator/appStore';
  import { LIVE_PARTNER_STALE_SECS } from '../live/liveTimings';
  import EntityDetails from './EntityDetails.svelte';
  import ProfilePanel from '../profile/ProfilePanel.svelte';
  import { waitForGlobeLoaded } from './viewer';

  /** Set by App.svelte from the current URL (see its own header comment) — the resource (author + d-tag) this deep link should open, once it's known locally. */
  export let deepLink: DeepLink | null = null;

  /** Hands the secret key (`nsec…`) to the profile panel on click — supplied by App.svelte, this component never touches the key store. */
  export let loadNsec: () => Promise<string>;

  const dispatch = createEventDispatcher();

  /** The profile panel (own identity, listings, missions, key backup) — opened by a click on the device's own location rings. */
  let profileOpen = false;

  $: ownListings = Object.values($appStore.listings)
    .filter((l) => l.author === $appStore.ownPubkey)
    .sort((a, b) => b.createdAt - a.createdAt);

  $: ownMissions = Object.values($appStore.missions)
    .filter((m) => m.author === $appStore.ownPubkey)
    .sort((a, b) => b.createdAt - a.createdAt);

  /** A profile row: same path as clicking the record's pin. The profile stays open, the details panel opens above it. */
  function openFromProfile(recordId: string) {
    if (!selectRecordById(recordId)) return;

    // `selectedRecord` is reactive and not updated yet — read the Store directly.
    const state = appStore.get();
    const record = state.listings[recordId] ?? state.missions[recordId];
    if (record) flyToRecord(record);
  }

  const activeMarkerIds = new Set<string>(); // record ids currently rendered as Cesium entities
  /**
   * Only the *id* is kept — the record itself is looked up in the Store on
   * every change (see selectedRecord below). Holding the record object would
   * freeze it at click time: an edited mission's new version arrives as a
   * new object in the Store, and the open panel would keep showing the old one.
   */
  let selectedId: string | null = null;

  /**
   * A record opened on request (a clicked list row, a deep link to someone
   * else's listing) that is NOT part of the drawn set: it gets a marker of
   * its own, and both go away together when its panel closes or the list
   * that asked for it is closed. Shown as given — it is a snapshot.
   */
  let temporaryRecord: ListingRecord | MissionRecord | null = null;
  let temporaryMarkerId: string | null = null;
  /** The newest OpenRequest already acted on — a request stays in the Store, it must only act once. */
  let handledNonce = 0;

  // ORDER MATTERS — keep these two reactive statements ABOVE
  // `$: selectedRecord` below. Both only change `selectedId` /
  // `temporaryRecord` from inside a function (handleOpenRequest,
  // selectRecordById); Svelte cannot see that, so it does not re-sort
  // the statements, and `selectedRecord` would be computed from the
  // state BEFORE the request — the panel would then only appear on the
  // next unrelated Store update (a click that "does nothing", a panel
  // that pops up later for an entry clicked earlier).
  $: handleOpenRequest($appStore.openRequest);

  // Deep-link resolution: keeps checking every time the Store changes
  // (a fresh discovery result, a fetch Orchestrator triggered for this
  // exact resource via its own `openDeepLink` prop, ...) until the target
  // record shows up, then stops — `deepLinkResolved` also stops it from
  // reopening itself if the person closes the panel afterward.
  let deepLinkResolved = false;

  $: if (deepLink && !deepLinkResolved && $appStore) {
    const state = appStore.get();

    const link = deepLink;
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
      selectRecordById(match.id);
      deepLinkResolved = true;
    }
  }

  /** Only what EntityDetails can show: a listing or a mission — always the Store's current version of the selected id (null once it's gone, e.g. deleted or expired). */
  let selectedRecord: ListingRecord | MissionRecord | null = null;
  $: selectedRecord = selectedId
    ? ($appStore.listings[selectedId] ?? $appStore.missions[selectedId] ?? null)
    : temporaryRecord;
  let globeReady = false;


  /** The one place a record gets selected, regardless of why — an entity click or a resolved deep link both funnel through this, across every record kind. */
  function selectRecordById(recordId: string): boolean {
    const state = appStore.get();
    const match = state.listings[recordId] ?? state.missions[recordId] ?? null;

    closeTemporary();
    selectedId = match ? recordId : null;
    return !!match;
  }

  function closeTemporary() {
    if (temporaryMarkerId) {
      try {
        entity.remove(temporaryMarkerId);
      } catch {
        // Cesium viewer already gone.
      }

      temporaryMarkerId = null;
    }

    temporaryRecord = null;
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
   * Acts on the Orchestrator's request to show a record (see OpenRequest
   * in appStore.ts). A request that is gone (null) means the list that made
   * it was closed: its temporary record and marker go with it.
   */
  function handleOpenRequest(request: AppState['openRequest']) {
    if (!request) {
      closeTemporary();
      return;
    }

    if (request.nonce === handledNonce) return;

    handledNonce = request.nonce;

    closeTemporary();

    if (request.temporary) {
      selectedId = null;
      temporaryRecord = request.record;

      if (hasRenderableLocation(request.record)) {
        try {
          temporaryMarkerId = `temp:${request.record.id}`;
          entity.add(temporaryMarkerId, entityOptionsFor(request.record));
        } catch {
          temporaryMarkerId = null;
        }
      }
    } else {
      selectedId = request.record.id;
    }

    if (request.fly) flyToRecord(request.record);
  }

  function colorFor(record: EntityRecord): string {
    if (record.kind === 'live') {
      return record.status === 'matched' ? '#57e389' : '#2ae9c9';
    }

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

  /** Whether a record has a location Cesium can actually render — false only for a (currently impossible, but defensively checked) locationless mission or point-kind mismatch. */
  function hasRenderableLocation(record: EntityRecord): boolean {
    if (record.kind === 'mission') {
      return true;
    }

    return !!record.location;
  }

  let drawnLivePlace = '';

  function syncMarkers(state: AppState) {
    const wanted = new Map<string, EntityRecord>();

    // A search that has run out leaves nothing on the map.
    if (state.live?.location && state.live.status !== 'expired') {
      wanted.set(state.live.id, state.live);
    }

    // A driver's own place moves while he searches: the marker is drawn anew there.
    const livePlace = state.live?.location ? `${state.live.location.latitude},${state.live.location.longitude}` : '';
    if (state.live && livePlace !== drawnLivePlace && activeMarkerIds.has(state.live.id)) {
      entity.remove(state.live.id);
      activeMarkerIds.delete(state.live.id);
    }
    drawnLivePlace = livePlace;

    for (const listing of Object.values(state.listings)) {
      if (listing.location) {
        wanted.set(listing.id, listing);
      }
    }

    for (const mission of Object.values(state.missions)) {
      wanted.set(mission.id, mission);
    }

    for (const id of activeMarkerIds) {
      if (wanted.has(id)) continue;

      entity.remove(id);
      activeMarkerIds.delete(id);
    }

    for (const [id, record] of wanted) {
      if (activeMarkerIds.has(id) || !hasRenderableLocation(record)) {
        continue;
      }

      try {
        entity.add(id, entityOptionsFor(record));
        activeMarkerIds.add(id);
      } catch {
        // Cesium viewer not mounted yet — retried on the next store change.
      }
    }
  }

  $: if (globeReady) syncMarkers($appStore);

  // ── Driver-side route preview ─────────────────────────────────────
  // record.offer (see appStore.ts's LiveRecord) is the one thing this
  // component treats as LIVE-specific rather than generic — it's never
  // populated on a rider's own record (toLiveRecord() only ever sets it
  // for a provider session), so this branch never fires for a rider.
  // Deliberately independent of syncMarkers/activeMarkerIds above:
  // route.preview() manages its own three entities (start marker, end
  // marker, connecting line) behind one RouteHandle, not the generic
  // entity.add(id)/entity.remove(id) scheme the rest of this file uses.
  let driverRoutePreview: RoutePreview | null = null;
  /** The offer's requestId currently drawn, or null — lets syncDriverRoutePreview tell "still the same offer" from "a different (or no) offer" without redrawing on every unrelated store tick. */
  let driverRouteKey: string | null = null;

  function isCoordinate(
    value: unknown
  ): value is { latitude: number; longitude: number } {
    return (
      !!value &&
      typeof (value as any).latitude === 'number' &&
      typeof (value as any).longitude === 'number'
    );
  }

  /** The offered/matched ride's pickup+drop-off, straight from record.offer.content.location — never reconstructed from the geohash (that's a discovery bucket, not a coordinate). Null whenever there's nothing to draw: no offer, a non-route location, or an incomplete one. */
  function extractOfferRoute(
    live: LiveRecord | null
  ): { from: { latitude: number; longitude: number }; to: { latitude: number; longitude: number } } | null {
    if (!live || live.role !== 'provider' || !live.offer) return null;

    const loc = (live.offer.content as Record<string, unknown> | undefined)
      ?.location as { geometry?: string; from?: unknown; to?: unknown } | undefined;

    if (loc?.geometry !== 'route' || !isCoordinate(loc.from) || !isCoordinate(loc.to)) {
      return null;
    }

    return { from: loc.from, to: loc.to };
  }

  function syncDriverRoutePreview(live: LiveRecord | null) {
    const requestId =
      live?.role === 'provider' ? live.offer?.requestId ?? null : null;

    if (requestId === driverRouteKey) return;

    driverRoutePreview?.remove();
    driverRoutePreview = null;
    driverRouteKey = null;

    const found = extractOfferRoute(live);
    if (!found || !requestId) return;

    try {
      driverRoutePreview = route.preview(found.from, found.to);
      driverRouteKey = requestId;

      // Same trigger as the route preview itself — fires exactly once
      // per new offer (new requestId), not on every store tick, since
      // both sit behind the same requestId dedup check above. Uses the
      // route's own bounding box rather than a fixed or distance-derived
      // height, so short and long routes both frame correctly — Cesium
      // computes the fitting camera height itself.
      const west = Math.min(found.from.longitude, found.to.longitude);
      const south = Math.min(found.from.latitude, found.to.latitude);
      const east = Math.max(found.from.longitude, found.to.longitude);
      const north = Math.max(found.from.latitude, found.to.latitude);

      // Add a fixed 1000 m padding on all sides
      const latPadding = 1000 / 111_320;
      const centerLat = (south + north) / 2;
      const lonPadding = 1000 / (111_320 * Math.cos((centerLat * Math.PI) / 180));

      camera.flyToRectangle({
        west: west - lonPadding,
        south: south - latPadding,
        east: east + lonPadding,
        north: north + latPadding,
      });
    } catch {
      // Cesium viewer not mounted yet — retried on the next store change.
    }
  }

  $: if (globeReady) syncDriverRoutePreview($appStore.live);

  // ─── Markers of a LIVE ride: yourself and the other side ───
  //
  // Both are shown from the match on, so both can find each other at the meeting point. The driver is drawn as a car,
  // the rider as a person. Your own marker follows this device's position (watched only while matched), independent of
  // the "Your Location!" marker; the other side's position arrives every 20 s and is drawn faded once it is older than
  // LIVE_PARTNER_STALE_SECS. After the ride is over both stay where they were, until "Close". The labels never change text
  // (the age is shown in the live overlay).
  // All drawing lives in cesium/liveMarker.ts, reached through api.ts.
  let ownMarker: LiveMarker | null = null;
  let partnerMarker: LiveMarker | null = null;
  let ownPosition: { longitude: number; latitude: number } | null = null;

  /** Creates, moves or removes one marker so that it shows `state` (null: nothing to show). */
  function syncLiveMarker(current: LiveMarker | null, state: LiveMarkerOptions | null): LiveMarker | null {
    if (!state) {
      current?.remove();
      return null;
    }

    try {
      if (current) {
        current.update(state);
        return current;
      }
      return liveMarkerApi.show(state);
    } catch (error) {
      // Cesium viewer not mounted yet — retried on the next store change.
      console.warn('Live marker:', error);
      return current;
    }
  }

  const isMatched = (live: LiveRecord | null) => live?.status === 'matched';

  /** The ride is over and its picture is still on screen. */
  const isFrozen = (live: LiveRecord | null) => live?.status === 'ended' && !!live.share;

  // Own position: from the one shared watch (held by the LIVE session); what was last seen stays for the frozen picture.
  const devicePosition = location.position;
  $: if (globeReady) {
    const fix = $devicePosition.fix;
    if (isMatched($appStore.live)) {
      if (fix) ownPosition = { longitude: fix.lon, latitude: fix.lat };
    } else if (!isFrozen($appStore.live)) {
      ownPosition = null;
    }
  }

  $: if (globeReady) {
    const live = $appStore.live;
    const ownIsDriver = live?.role === 'provider';
    const sent = live?.share?.own;
    const position = ownPosition ?? (sent ? { longitude: sent.lon, latitude: sent.lat } : null);

    ownMarker = syncLiveMarker(
      ownMarker,
      (isMatched(live) || isFrozen(live)) && position
        ? { kind: ownIsDriver ? 'car' : 'person', own: true, ...position, label: 'You', stale: false }
        : null
    );
  }

  $: if (globeReady) {
    const live = $appStore.live;
    const now = $appStore.liveNow;
    const partner = isMatched(live) || isFrozen(live) ? live?.share?.partner ?? null : null;
    const ownIsDriver = live?.role === 'provider';

    partnerMarker = syncLiveMarker(
      partnerMarker,
      partner
        ? {
            kind: ownIsDriver ? 'person' : 'car',
            own: false,
            longitude: partner.lon,
            latitude: partner.lat,
            label: ownIsDriver ? 'Rider' : 'Driver',
            stale: isMatched(live) && now > 0 && now - partner.at > LIVE_PARTNER_STALE_SECS,
          }
        : null
    );
  }

  function enableEntityPicking() {
    try {
      pick.entity.enable((picked) => {
        // entity.add(id, ...) sets Cesium's own Entity.id to our record id
        // directly, so a PickedEntity wrapping that entity exposes the
        // same id — no separate lookup table needed.
        const recordId = (picked as unknown as { id?: string })?.id;

        if (!recordId) return;

        // The pulsing "Your Location!" rings open the profile instead of zooming in.
        if (
          recordId === 'Your Location!' ||
          recordId === 'Your Location!_outer' ||
          recordId === 'Your Location!_inner'
        ) {
          profileOpen = true;
          return;
        }

        selectRecordById(recordId);
      });
    } catch {
      // Cesium viewer not mounted yet — try again shortly.
      setTimeout(enableEntityPicking, 500);
    }
  }

  const USER_DOT_IDS = ['Your Location!_outer', 'Your Location!_inner', 'Your Location!'];
  let userDotShown = false;
  let userDotPending = false;
  let startFlightDone = false;

  /** The position, once: the shared watch is held for as long as it takes to get the first fix. */
  async function currentPosition(): Promise<{ longitude: number; latitude: number }> {
    const release = devicePosition.retain();
    try {
      const fix = await devicePosition.waitForFix();
      return { longitude: fix.lon, latitude: fix.lat };
    } finally {
      release();
    }
  }

  function placeUserDot(longitude: number, latitude: number) {
    removeUserDot();
    const position = Cesium.Cartesian3.fromDegrees(longitude, latitude);
    const startTime = performance.now();

    const outerPulse = new Cesium.CallbackProperty(() => {
      const t = (performance.now() - startTime) / 1000;
      return 22 + 4 * Math.sin((2 * Math.PI * t) / 4);
    }, false);

    const innerPulse = new Cesium.CallbackProperty(() => {
      const t = (performance.now() - startTime) / 1000 - 0.7;
      return 13 + 3 * Math.sin((2 * Math.PI * t) / 4);
    }, false);

    entity.add('Your Location!_outer', {
      position,
      point: {
        pixelSize: outerPulse,
        color: Cesium.Color.fromCssColorString('#4285F4').withAlpha(0.04),
        outlineColor: Cesium.Color.fromCssColorString('#4285F4').withAlpha(0.7),
        outlineWidth: 2,
      },
    });

    entity.add('Your Location!_inner', {
      position,
      point: {
        pixelSize: innerPulse,
        color: Cesium.Color.fromCssColorString('#FF6D00').withAlpha(0.04),
        outlineColor: Cesium.Color.fromCssColorString('#FF6D00').withAlpha(0.7),
        outlineWidth: 2,
      },
    });

    entity.add('Your Location!', {
      position,
      point: {
        pixelSize: 4,
        color: Cesium.Color.WHITE.withAlpha(0.85),
      },
    });
    userDotShown = true;
  }

  function removeUserDot() {
    for (const id of USER_DOT_IDS) entity.remove(id);
    userDotShown = false;
  }

  const flyToPosition = (longitude: number, latitude: number, height = 10000000) =>
    camera.flyTo({ longitude, latitude, height }, { duration: 1.5 });

  /** The "My location" button zooms in to this height (a district), but never out. */
  const LOCATE_HEIGHT_M = 3000;

  /** The dot is there from the start until a LIVE session begins (submit/search) and again after it is closed. */
  async function showUserLocation() {
    if (userDotShown || userDotPending) return;
    userDotPending = true;
    try {
      const { longitude, latitude } = await currentPosition();
      if (!userDotWanted($appStore)) return;
      placeUserDot(longitude, latitude);
      if (!startFlightDone) {
        startFlightDone = true;
        await flyToPosition(longitude, latitude);
      }
    } catch (error) {
      console.warn('[EntityLayer] User location unavailable:', error);
    } finally {
      userDotPending = false;
    }
  }

  /** The "My location" button: reads the position afresh, moves the dot there and flies the camera to it. */
  export async function locateMe() {
    try {
      const { longitude, latitude } = await currentPosition();
      if (!userDotWanted($appStore)) return;
      placeUserDot(longitude, latitude);
      await flyToPosition(longitude, latitude, Math.min(LOCATE_HEIGHT_M, camera.getState().height));
    } catch (error) {
      console.warn('[EntityLayer] User location unavailable:', error);
    }
  }

  // Not before the start has looked for a stored LIVE session: after a restart in the middle of a ride there is no dot and no flight.
  const userDotWanted = (state: AppState) => state.liveRestored && !state.live && !state.liveElsewhere;

  $: if (globeReady) {
    if (userDotWanted($appStore)) void showUserLocation();
    else if ($appStore.liveRestored) {
      startFlightDone = true;
      if (userDotShown) removeUserDot();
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

    for (const id of activeMarkerIds) {
      entity.remove(id);
    }

    activeMarkerIds.clear();

    closeTemporary();

    driverRoutePreview?.remove();
    driverRoutePreview = null;

    ownMarker?.remove();
    ownMarker = null;
    partnerMarker?.remove();
    partnerMarker = null;
  });
</script>

{#if profileOpen}
  <ProfilePanel
    ownPubkey={$appStore.ownPubkey}
    listings={ownListings}
    missions={ownMissions}
    reloadRequired={$appStore.reloadRequired}
    importError={$appStore.keyImportError}
    {loadNsec}
    on:open={(e) => openFromProfile(e.detail.id)}
    on:importKey={(e) => dispatch('importKey', e.detail)}
    on:reload={() => window.location.reload()}
    on:close={() => (profileOpen = false)}
  />
{/if}

{#if selectedRecord}
<EntityDetails
record={selectedRecord}
ownPubkey={$appStore.ownPubkey}
busy={$appStore.inFlight}
on:close={() => {
selectedId = null;
closeTemporary();
}}
on:delete={(e) => {
dispatch('delete', e.detail);
selectedId = null;
closeTemporary();
}}
on:submit={(e) => dispatch('missionSubmit', e.detail)}
/>
{/if}

<style>
</style>
