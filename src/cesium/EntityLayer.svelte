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
  import { camera, entity, pick, location } from './api';
  import type { EntityOptions } from './api';
  import { appStore, type AppState, type ListingRecord, type MissionRecord, type DeepLink } from '../orchestrator/appStore';
  import EntityDetails from './EntityDetails.svelte';
  import ProfilePanel from '../profile/ProfilePanel.svelte';
  import { waitForGlobeLoaded } from './viewer';

  /** Set by App.svelte from the current URL (see its own header comment) — the resource (author + d-tag) this deep link should open, once it's known locally. */
  export let deepLink: DeepLink | null = null;

  /** Hands the secret key (`nsec…`) to the profile panel on click — supplied by App.svelte, this component never touches the key store. */
  export let loadNsec: () => Promise<string>;

  const dispatch = createEventDispatcher();

  /** What is drawn as a pin here. A LIVE ride is drawn by LiveLayer.svelte. */
  type EntityRecord = ListingRecord | MissionRecord;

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
  // record shows up, then stops — `resolvedLink` also stops it from
  // reopening itself if the person closes the panel afterward.
  let resolvedLink: DeepLink | null = null;

  $: if (deepLink && deepLink !== resolvedLink && $appStore) {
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
      resolvedLink = link;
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
  const devicePosition = location.position;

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
  const userDotWanted = (state: AppState) => state.liveRestored && !state.live;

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
