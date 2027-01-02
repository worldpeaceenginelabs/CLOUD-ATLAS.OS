<script lang="ts">
  // CornerButtons.svelte
  // -----------------------------------------------------------------------
  // The round glass buttons in the corners: MissionTV (top right), About
  // (bottom left), My location (bottom right) and, in the apps, Paste a link
  // above it: the apps have no address bar. While the person zooms, the camera's
  // height stands at the right edge, halfway up. Dumb: a tap goes to the Store
  // (openMissionTV, openAbout, receivePastedLink) or to the map
  // (location.locateMe), the height comes
  // from the map (camera.watchZoom). OverlayLayer.svelte shows it.
  // -----------------------------------------------------------------------
  import { onMount } from 'svelte';
  import { fade, slide } from 'svelte/transition';
  import { appStore, openMissionTV, openAbout, receivePastedLink } from './orchestrator/appStore';
  import { camera, location } from './cesium/api';
  import { shell } from './shared/shell';

  const inApp = !!shell();

  /** The camera's height, only while it is to be seen. The globe is mounted before this component. */
  let height: string | null = null;
  onMount(() => camera.watchZoom((text) => (height = text)));

  /** The field that slides out of the Paste button, and what is in it. */
  let pasting = false;
  let pasted = '';

  function togglePaste() {
    pasting = !pasting;
    pasted = '';
  }

  /** A link that is none leaves the field open with what was typed. */
  function openLink() {
    if (pasted.trim() && receivePastedLink(pasted)) togglePaste();
  }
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

{#if height}
  <div class="height-display" transition:fade={{ duration: 200 }}>{height}</div>
{/if}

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

  {#if inApp}
    <button class="corner-btn paste-btn" on:click={togglePaste} title="Paste a link" aria-label="Paste a link" aria-expanded={pasting}>
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/>
        <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>
      </svg>
    </button>

    {#if pasting}
      <form class="paste-field" on:submit|preventDefault={openLink} transition:slide={{ axis: 'x', duration: 180 }}>
        <input type="text" placeholder="Paste a link" aria-label="Paste a link" bind:value={pasted} />
        <button type="submit">Open</button>
      </form>
    {/if}
  {/if}
{/if}

<style>
  /* Round-cornered glass buttons — look only, position comes from the per-button rules below. */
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
    top: 0;
    right: 0;
  }

  /* In portrait a window reaches this corner, so the button
     would peek out behind it: it goes away while any window is open. */
  @media (orientation: portrait) {
    :global(body:has(.modal-panel)) .mission-tv-btn {
      display: none;
    }
  }

  /* About button (bottom left) */
  .about-btn {
    bottom: 0;
    left: 0;
  }

  /* My location button (bottom right) */
  .locate-btn {
    bottom: 0;
    right: 0;
  }

  /* The camera's height (right edge, halfway up): the buttons' glass, but nothing to tap. */
  .height-display {
    position: absolute;
    z-index: 1000;
    right: 0;
    top: 50%;
    transform: translateY(-50%);
    height: 32px;
    padding: 0 12px;
    display: flex;
    align-items: center;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.1);
    border: 1px solid rgba(255, 255, 255, 0.3);
    -webkit-backdrop-filter: blur(10px);
    backdrop-filter: blur(10px);
    box-shadow: 0 4px 6px rgba(0, 0, 0, 0.1);
    color: white;
    font: 600 13px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    pointer-events: none;
  }

  /* Paste a link (above My location) */
  .paste-btn {
    bottom: 48px;
    right: 0;
  }

  /* Its field, to the left of the button. */
  .paste-field {
    position: absolute;
    z-index: 1000;
    right: 48px;
    bottom: 48px;
    box-sizing: border-box;
    display: flex;
    width: min(22em, calc(100% - 48px));
    height: 40px;
    overflow: hidden;
    border: var(--glass-border);
    border-radius: 10px;
    background: var(--glass-bg);
    -webkit-backdrop-filter: var(--glass-blur);
    backdrop-filter: var(--glass-blur);
  }

  .paste-field input {
    flex: 1;
    min-width: 0;
    padding: 0 12px;
    border: none;
    outline: none;
    background: none;
    color: #fff;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  }

  .paste-field button {
    flex-shrink: 0;
    padding: 0 14px;
    border: none;
    background: linear-gradient(90deg, #335bf4, #2ae9c9);
    color: #06080c;
    font-weight: 600;
    cursor: pointer;
  }
</style>
