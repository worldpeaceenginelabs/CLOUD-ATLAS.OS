<script lang="ts">
  import type * as Cesium from 'cesium';
  import { onMount, onDestroy } from 'svelte';
  import { createViewer, destroyViewer, type CreateViewerOptions } from './cesium/viewer';

  /** Forwarded verbatim to createViewer(). See cesium/viewer.ts for what it accepts. */
  export let options: CreateViewerOptions = {};

  let container: HTMLDivElement;
  let viewer: Cesium.Viewer | undefined;

  onMount(() => {
    viewer = createViewer(container, options);
  });

  onDestroy(() => {
  viewer && destroyViewer(viewer);
  viewer = undefined;
});

  export function getViewer(): Cesium.Viewer | undefined {
    return viewer;
  }
</script>

<div class="cesium-container" bind:this={container} />

<style>
  .cesium-container {
    width: 100%;
    height: 100%;
  }

  /* Hide the Cesium ion logo */
  :global(.cesium-credit-logoContainer) {
    display: none !important;
  }

  /* Hide the "Data attribution" link (opens the lightbox) */
  :global(.cesium-credit-expand-link) {
    display: none !important;
  }

  /* The credit bar sits at the bottom centre of the screen. Fixed, so it follows the screen and not the globe
     layer, which is larger than the screen (see App.svelte). */
  :global(.cesium-viewer-bottom) {
    position: fixed !important;
    left: 50% !important;
    right: auto !important;
    bottom: env(safe-area-inset-bottom, 0px) !important;
    transform: translateX(-50%);
    text-align: center;
  }
</style>
