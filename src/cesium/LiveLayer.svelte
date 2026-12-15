<script lang="ts">
  // cesium/LiveLayer.svelte
  //
  // What LIVE puts on the globe: the route with PICKUP and DROP, the rings of the other
  // side, the camera on the route and the north-up lock. It only draws what it
  // is given (liveMap() in live/liveView.ts) and knows nothing about the Store,
  // the menu or the two sides of a ride. The own location rings are not its job.

  import { onMount, onDestroy } from 'svelte';
  import { camera, locationRings, ready, route as routeApi } from './api';
  import type { LocationRings, LocationRingsOptions, RoutePreview } from './api';

  type Point = { latitude: number; longitude: number };

  export let route: {
    key: string;
    from: Point;
    to: Point | null;
    circle: { longitude: number; latitude: number; radius: number } | null;
    draft: boolean;
  } | null = null;
  export let partner: LocationRingsOptions | null = null;
  /** North stays up, no turning or tilting. */
  export let northUp = false;
  /** Fullscreen or split view: the route is centred again on a change. */
  export let fullscreen = false;

  /** The other side's rings, told apart from one's own at a glance. */
  const PARTNER_COLOR = '#22C55E';

  /** `shape`: what was drawn, to tell when something else is to be drawn. */
  type Drawn = { handle: RoutePreview; shape: string };

  let globeReady = false;
  let drawn: Drawn | null = null;
  /** The route and view the camera was last centred for. */
  let centred = '';
  let partnerRings: LocationRings | null = null;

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
    const { from, to, circle } = next;
    const shape = JSON.stringify([from, to, circle]);
    if (!drawn || drawn.shape !== shape) {
      removeRoute();
      drawn = { handle: routeApi.preview(from, to, { fromLabel: 'PICKUP', toLabel: 'DROP', circle: circle ?? undefined }), shape };
    }

    // A route that is still being chosen is drawn, but the dialog flies the camera.
    if (next.draft || !to) return;

    const wanted = `${next.key}|${full}`;
    if (wanted === centred) return;
    centred = wanted;
    // As high above the middle of the route as it is long, looking straight down, north up.
    void routeApi.flyTo(from, to, { duration: 1 });
  }

  function syncPartner(next: typeof partner) {
    if (!next) {
      partnerRings?.remove();
      partnerRings = null;
    } else if (partnerRings) partnerRings.update(next);
    else partnerRings = locationRings.show(next, { color: PARTNER_COLOR });
  }

  $: if (globeReady) camera.lockNorthUp(northUp);
  $: if (globeReady) syncRoute(route, fullscreen);
  $: if (globeReady) syncPartner(partner);

  onMount(async () => {
    await ready();
    globeReady = true;
  });

  onDestroy(() => {
    // The viewer may be gone already, and everything on it with it.
    try {
      removeRoute();
      partnerRings?.remove();
    } catch {
      // nothing left to remove
    }
  });
</script>
