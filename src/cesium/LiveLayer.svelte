<script lang="ts">
  // cesium/LiveLayer.svelte
  //
  // Everything LIVE puts on the globe: the route with PICKUP and DROP, the two
  // markers, the camera on the route and the north-up lock. It only draws what
  // it is given (liveMap() in live/liveView.ts) and knows nothing about the
  // Store, the menu or the two sides of a ride.

  import { onMount, onDestroy } from 'svelte';
  import { camera, liveMarker, location, ready, route as routeApi } from './api';
  import type { LiveMarker, LiveMarkerOptions, RoutePreview } from './api';

  type Point = { latitude: number; longitude: number };
  type Marker = LiveMarkerOptions & { /** Stays where it is once drawn. */ frozen: boolean };

  export let route: { key: string; from: Point; to: Point } | null = null;
  export let own: Marker | null = null;
  export let partner: Marker | null = null;
  /** North stays up, no turning or tilting. */
  export let northUp = false;
  /** Fullscreen or split view: the route is centred again on a change. */
  export let fullscreen = false;

  /** The camera is never closer to a route than this. */
  const MIN_HEIGHT_M = 3000;
  /** The pickup follows the GPS; the line is redrawn only when it has moved this far. */
  const REDRAW_AFTER_M = 15;

  type Drawn = { handle: RoutePreview; from: Point; to: Point };
  type Shown = { handle: LiveMarker; kind: Marker['kind'] } | null;

  let globeReady = false;
  let drawn: Drawn | null = null;
  /** The route and view the camera was last centred for. */
  let centred = '';
  let ownShown: Shown = null;
  let partnerShown: Shown = null;

  function removeRoute() {
    drawn?.handle.remove();
    drawn = null;
  }

  function syncRoute(next: typeof route, full: boolean) {
    if (!next) {
      removeRoute();
      centred = '';
      return;
    }
    const { from, to } = next;
    if (
      !drawn ||
      drawn.to.latitude !== to.latitude ||
      drawn.to.longitude !== to.longitude ||
      routeApi.view(drawn.from, from).distance >= REDRAW_AFTER_M
    ) {
      removeRoute();
      drawn = { handle: routeApi.preview(from, to, { from: 'PICKUP', to: 'DROP' }), from, to };
    }

    const wanted = `${next.key}|${full}`;
    if (wanted === centred) return;
    centred = wanted;
    // As high above the middle of the route as it is long, looking straight down, north up.
    const { longitude, latitude, distance } = routeApi.view(from, to);
    void camera.flyTo({ longitude, latitude, height: Math.max(MIN_HEIGHT_M, distance) }, { duration: 1 });
  }

  function syncMarker(shown: Shown, next: Marker | null): Shown {
    if (shown && shown.kind !== next?.kind) {
      shown.handle.remove();
      shown = null;
    }
    if (!next) return null;
    if (!shown) return { handle: liveMarker.show(next), kind: next.kind };
    if (!next.frozen) shown.handle.update(next);
    return shown;
  }

  $: if (globeReady) camera.lockNorthUp(northUp);
  $: if (globeReady) syncRoute(route, fullscreen);
  $: if (globeReady) ownShown = syncMarker(ownShown, own);
  $: if (globeReady) partnerShown = syncMarker(partnerShown, partner);

  /** The "My location" button during LIVE: over this device's position, at the height the camera has. */
  export async function locate() {
    const release = location.position.retain();
    try {
      const { lat, lon } = await location.position.waitForFix();
      await camera.flyTo({ longitude: lon, latitude: lat, height: camera.getState().height }, { duration: 1 });
    } catch (error) {
      console.warn('[LiveLayer] Position unavailable:', error);
    } finally {
      release();
    }
  }

  onMount(async () => {
    await ready();
    globeReady = true;
  });

  onDestroy(() => {
    // The viewer may be gone already, and everything on it with it.
    try {
      removeRoute();
      ownShown?.handle.remove();
      partnerShown?.handle.remove();
    } catch {
      // nothing left to remove
    }
  });
</script>
