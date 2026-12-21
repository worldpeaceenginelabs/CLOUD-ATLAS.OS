<script lang="ts">
  // CornerButtons.svelte
  // -----------------------------------------------------------------------
  // The three round glass buttons in the corners: MissionTV (top right),
  // About (bottom left) and My location (bottom right). Dumb: a tap goes to
  // the Store (openMissionTV, openAbout) or to the map (location.locateMe).
  // OverlayLayer.svelte shows it.
  // -----------------------------------------------------------------------
  import { appStore, openMissionTV, openAbout } from './orchestrator/appStore';
  import { location } from './cesium/api';
</script>

<!-- Hidden while a window is open on a phone or in portrait — see the rule in <style>. -->
<button class="corner-btn mission-tv-btn" data-onboarding="missiontv" on:click={openMissionTV} title="MissionTV">
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <rect x="2" y="7" width="20" height="15" rx="2" ry="2"/>
    <polyline points="17 2 12 7 7 2"/>
  </svg>
</button>

<button class="corner-btn about-btn" on:click={openAbout} title="About">
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <circle cx="12" cy="12" r="10"/>
    <line x1="12" y1="16" x2="12" y2="12"/>
    <line x1="12" y1="8" x2="12.01" y2="8"/>
  </svg>
</button>

{#if $appStore.liveRestored}
  <button class="corner-btn locate-btn" on:click={() => location.locateMe()} title="My location" aria-label="My location">
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <circle cx="12" cy="12" r="3"/>
      <circle cx="12" cy="12" r="8"/>
      <line x1="12" y1="2" x2="12" y2="4"/>
      <line x1="12" y1="20" x2="12" y2="22"/>
      <line x1="2" y1="12" x2="4" y2="12"/>
      <line x1="20" y1="12" x2="22" y2="12"/>
    </svg>
  </button>
{/if}

<style>
  /* Round-cornered glass buttons — look only, position comes from the per-button rules below.
     --edge-gap is the distance from the screen edge, defined on .workspace in App.svelte
     (the top/bottom edges add their safe-area inset on top of it). */
  .corner-btn {
    position: absolute;
    z-index: 1000;
    width: 40px;
    height: 40px;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.1);
    border: 1px solid rgba(255, 255, 255, 0.3);
    -webkit-backdrop-filter: blur(10px);
    backdrop-filter: blur(10px);
    box-shadow: 0 4px 6px rgba(0, 0, 0, 0.1);
    color: white;
    padding: 0;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    transition: all 0.2s;
  }

  .corner-btn:hover {
    background: rgba(255, 255, 255, 0.2);
    transform: translateY(-2px);
    box-shadow: 0 6px 12px rgba(0, 0, 0, 0.2);
  }

  /* MissionTV button (top right) */
  .mission-tv-btn {
    z-index: 25; /* behind the LIVE panel (30), above the details (22) */
    top: calc(var(--edge-gap) + env(safe-area-inset-top, 0px));
    right: var(--edge-gap);
  }

  /* On a phone, or in portrait, a window reaches this corner, so the button
     would peek out behind it: it goes away while any window is open. */
  @media (max-width: 700px), (orientation: portrait) {
    :global(body:has(.modal-panel)) .mission-tv-btn {
      display: none;
    }
  }

  /* About button (bottom left) */
  .about-btn {
    bottom: calc(var(--edge-gap) + env(safe-area-inset-bottom, 0px));
    left: var(--edge-gap);
  }

  /* My location button (bottom right) */
  .locate-btn {
    bottom: calc(var(--edge-gap) + env(safe-area-inset-bottom, 0px));
    right: var(--edge-gap);
  }
</style>
