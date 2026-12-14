<script lang="ts">
  // cesium/LiveLayer.svelte
  //
  // What LIVE puts on the globe: the route with DROP, the rings of the other
  // side, the camera on the route and the north-up lock. It only draws what it
  // is given (liveMap() in live/liveView.ts) and knows nothing about the Store,
  // the menu or the two sides of a ride. The own location rings are not its job.

  import { onMount, onDestroy } from 'svelte';
  import { camera, locationRings, ready, route as routeApi } from './api';
  import type { LocationRings, LocationRingsOptions, RoutePreview } from './api';

  type Point = { latitude: number; longitude: number };

  export let route: { key: string; from: Point; to: Point } | null = null;
  export let partner: LocationRingsOptions | null = null;
  /** North stays up, no turning or tilting. */
  export let northUp = false;
  /** Fullscreen or split view: the route is centred again on a change. */
  export let fullscreen = false;

  /** The camera is never closer to a route than this. */
  const MIN_HEIGHT_M = 3000;
  /** The pickup follows the GPS; the line is redrawn only when it has moved this far. */
  const REDRAW_AFTER_M = 15;
  /** The other side's rings, told apart from one's own at a glance. */
  const PARTNER_COLOR = '#22C55E';

  type Drawn = { handle: RoutePreview; from: Point; to: Point };

  let globeReady = false;
  let drawn: Drawn | null = null;
  /** The route and view the camera was last centred for, and how high it went. */
  let centred = '';
  let centredHeight: number | undefined;
  let partnerRings: LocationRings | null = null;

  function removeRoute() {
    drawn?.handle.remove();
    drawn = null;
  }

  function syncRoute(next: typeof route, full: boolean) {
    if (!next) {
      removeRoute();
      centred = '';
      centredHeight = undefined;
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
      drawn = { handle: routeApi.preview(from, to, { startPoint: false, toLabel: 'DROP' }), from, to };
    }

    const wanted = `${next.key}|${full}`;
    if (wanted === centred) return;
    centred = wanted;
    // As high above the middle of the route as it is long, looking straight down, north up.
    const { longitude, latitude, distance } = routeApi.view(from, to);
    centredHeight = Math.max(MIN_HEIGHT_M, distance);
    void camera.flyTo({ longitude, latitude, height: centredHeight }, { duration: 1 });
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

  /** The height the camera was given for the route on screen; undefined without one. */
  export function zoomLimit(): number | undefined {
    return centredHeight;
  }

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
