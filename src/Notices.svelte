<script lang="ts">
  // Notices.svelte
  // -----------------------------------------------------------------------
  // Everything the app says to the person that is no window of its own: the
  // tooltip of the chosen model, the toast, the status pill of the
  // Orchestrator and the four questions ("Open link", "Close window", "Block", "Get the full app").
  // Dumb: it reads the Store, and what the person taps goes back through
  // the named functions of appStore.ts. OverlayLayer.svelte shows it.
  // -----------------------------------------------------------------------
  import { appStore, closeToast, closeNeedApp, declineLink, acceptOfferedLink, confirmMenuSwitch, declineMenuSwitch, requestAbort, showTooltip, requestBlock, closeBlockQuestion } from './orchestrator/appStore';
  import { shortLink } from './shared/windowLock';
  import { platform } from './shared/shell';
  import ModalHeader from './shared/ModalHeader.svelte';

  // The newest release carries both files under these names.
  const RELEASE = 'https://github.com/worldpeaceenginelabs/CLOUD-ATLAS.OS/releases/latest/download';
  const ANDROID_FILE = `${RELEASE}/CloudAtlasOS.apk`;
  const WINDOWS_FILE = `${RELEASE}/CloudAtlasOS-Setup.exe`;

  const onIOS = platform() === 'ios';

  /** The LiveView is on screen: everything about a LIVE ride is said there, and the pill is not shown. */
  $: liveScreen = !!($appStore.live || $appStore.liveStart);

  $: statusVisible = !liveScreen && ($appStore.inFlight || !!$appStore.lastError);
</script>

{#if $appStore.tooltip}
  <!-- svelte-ignore a11y-click-events-have-key-events a11y-no-static-element-interactions -->
  <div class="model-tooltip" on:click={() => showTooltip(null)}>
    <p class="desc">{$appStore.tooltip.description}</p>
    <p class="ex">{$appStore.tooltip.examples}</p>
  </div>
{/if}

{#if statusVisible}
  <div class="orchestrator-status">
    {#if $appStore.inFlight}
      <span class="row busy">{$appStore.busyText ?? 'Synchronizing…'}</span>

      {#if !$appStore.publishing}
        <button class="abort" on:click={requestAbort}>Abort</button>
      {/if}
    {/if}

    {#if $appStore.lastError}
      <span class="row error">{$appStore.lastError}</span>
    {/if}
  </div>
{/if}

<!-- The app was opened with a link while this window runs. -->
{#if $appStore.offeredLink}
  <div class="link-backdrop">
    <div class="link-dialog glass-window" role="dialog" aria-modal="true" aria-label="Open link">
      <p>Open <b>{shortLink($appStore.offeredLink)}</b> here? Unsaved changes will be lost.</p>
      <div class="link-actions">
        <button on:click={declineLink}>No</button>
        <button class="yes" on:click={acceptOfferedLink}>Yes</button>
      </div>
    </div>
  </div>
{/if}

<!-- A window of the menu is asked for while another has unsaved work in it. -->
{#if $appStore.menuSwitch}
  <div class="link-backdrop">
    <div class="link-dialog glass-window" role="dialog" aria-modal="true" aria-label="Close window">
      <p>Close this window? Your input will be lost.</p>
      <div class="link-actions">
        <button on:click={declineMenuSwitch}>No</button>
        <button class="yes" on:click={confirmMenuSwitch}>Yes</button>
      </div>
    </div>
  </div>
{/if}

<!-- "Block" was tapped on someone else's listing or mission. -->
{#if $appStore.blockQuestion}
  <div class="link-backdrop">
    <div class="link-dialog glass-window" role="dialog" aria-modal="true" aria-label="Block">
      <p>Block for 90 days?</p>
      <div class="link-actions block-actions">
        <button class="block" on:click={() => requestBlock(false)}>This {$appStore.blockQuestion.kind}</button>
        <button class="block" on:click={() => requestBlock(true)}>Everything from this author</button>
        <button on:click={closeBlockQuestion}>Back</button>
      </div>
    </div>
  </div>
{/if}

{#if $appStore.needApp}
  <div class="link-backdrop">
    <div class="link-dialog app-dialog glass-window" role="dialog" aria-modal="true" aria-label="Get the full app">
      <ModalHeader title="Get the full app" onClose={closeNeedApp} />
      <div class="app-body">
        <p>{$appStore.needApp.text}</p>
        {#if onIOS}
          <p class="no-app">There is no app for iPhone or iPad yet.</p>
        {/if}
        <div class="link-actions">
          {#if $appStore.needApp.openOn.includes('android')}
            <a href={ANDROID_FILE}>Android</a>
          {/if}
          {#if $appStore.needApp.openOn.includes('windows')}
            <a href={WINDOWS_FILE}>Windows</a>
          {/if}
        </div>
      </div>
    </div>
  </div>
{/if}

{#if $appStore.toast}
  <button class="toast" aria-live="polite" on:click={closeToast}>{$appStore.toast}</button>
{/if}

<style>
  /* Tooltip: always at the same place, in portrait and landscape alike — bottom right, right-aligned, just above the
     buttons there (40px high each). It slides in from the
     right edge. A tap on it closes it. z-index 21: above the profile (19), below the details' panel (22). */
  .model-tooltip {
    position: fixed;
    z-index: 21;
    pointer-events: auto;

    left: 0;
    right: 0;
    bottom: 50px;

    margin-left: auto;
    max-width: 320px;

    background: var(--glass-bg);
    backdrop-filter: var(--glass-blur);
    -webkit-backdrop-filter: var(--glass-blur);
    border: var(--glass-border);
    border-radius: var(--glass-radius);
    padding: 10px 14px;

    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    font-size: 0.82em;
    line-height: 1.4;
    color: #ddd;
    text-align: center;

    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.4);
    animation: tooltip-in 150ms ease-out;
  }

  @keyframes tooltip-in {
    from {
      opacity: 0;
      transform: translateX(24px);
    }
    to {
      opacity: 1;
      transform: translateX(0);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .model-tooltip {
      animation: none;
    }
  }

  .model-tooltip .desc {
    margin: 0 0 6px;
    color: #fff;
    font-weight: 600;
  }

  .model-tooltip .ex {
    margin: 0;
    color: #9aa4b2;
  }

  .orchestrator-status {
    position: fixed;
    left: 50%;
    bottom: 1.5em;
    transform: translateX(-50%);
    z-index: 30;
    display: flex;
    align-items: center;
    gap: 0.75em;
    padding: 0.5em 1em;
    background: var(--glass-bg);
    backdrop-filter: var(--glass-blur);
    -webkit-backdrop-filter: var(--glass-blur);
    border: var(--glass-border);
    border-radius: 999px;
    color: #fff;
    font: 0.8em -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4);
  }

  .row {
    white-space: nowrap;
  }

  .row.busy {
    color: #2ae9c9;
  }

  .row.error {
    color: #ff6b6b;
  }

  .abort {
    background: transparent;
    border: 1px solid #ff6b6b;
    color: #ff6b6b;
    font-weight: 600;
    padding: 0.3em 0.85em;
    border-radius: 999px;
    cursor: pointer;
    font-size: 1em;
  }

  .abort:hover,
  .abort:focus-visible {
    background: rgba(255, 107, 107, 0.12);
  }

  /* The questions and the toast sit above every window, the menu's (9999) included. */
  .link-backdrop {
    position: fixed;
    inset: 0;
    z-index: 10001;
    display: flex;
    align-items: center;
    justify-content: center;
    background: rgba(0, 0, 0, 0.65);
  }

  .link-dialog {
    width: min(24em, 100%);
    padding: 1.4em;
    color: #fff;
    text-align: center;
    font: 1em -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
  }

  .link-dialog b {
    overflow-wrap: anywhere;
  }

  .link-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.7em;
  }

  .link-actions button {
    flex: 1;
    padding: 0.55em 1em;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.35);
    background: transparent;
    color: #fff;
    font: inherit;
    font-weight: 600;
    cursor: pointer;
  }

  .link-actions a {
    flex: 1 1 40%;
    padding: 0.55em 1em;
    border-radius: 999px;
    background: linear-gradient(90deg, #335bf4, #2ae9c9);
    color: #0b0b0d;
    font-weight: 600;
    text-align: center;
    text-decoration: none;
  }

  /* One below the other: the two things to block, then back. */
  .block-actions {
    flex-direction: column;
  }

  .link-actions button.block {
    border-color: #ff6b6b;
    color: #ff6b6b;
  }

  /* The header bar sits flush with the edge of the window. */
  .app-dialog {
    padding: 0;
    overflow: hidden;
  }

  .app-body {
    padding: 1.4em;
  }

  .app-body .no-app {
    color: #ff6b6b;
  }

  .link-actions button.yes {
    border: none;
    background: linear-gradient(90deg, #335bf4, #2ae9c9);
    color: #0b0b0d;
  }

  .toast {
    position: fixed;
    left: 0;
    right: 0;
    margin: 0 auto;
    bottom: 5.5em;
    z-index: 10001;
    width: fit-content;
    padding: 0.7em 1.2em;
    border-radius: 999px;
    border: var(--glass-border);
    background: var(--glass-bg);
    backdrop-filter: var(--glass-blur);
    -webkit-backdrop-filter: var(--glass-blur);
    color: #fff;
    font: 0.9em -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    cursor: pointer;
  }

  /* The apps' Paste button sits above My location (CornerButtons.svelte): the tooltip moves above it, and the toast
     above its open field. */
  :global(body:has(.paste-btn)) .model-tooltip {
    bottom: 98px;
  }

  :global(body:has(.paste-field)) .toast {
    bottom: 100px;
  }
</style>
