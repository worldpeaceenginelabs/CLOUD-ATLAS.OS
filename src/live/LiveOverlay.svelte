<script lang="ts">
  // src/live/LiveOverlay.svelte
  //
  // Presentational-only Rider/Driver UI for the currently active LIVE
  // session. It draws what liveView() (liveView.ts) returns for the record
  // the Orchestrator publishes ($appStore.live, passed straight through) and
  // decides nothing itself: no texts per state, no logic about who sees what.
  // It never touches the Store and knows nothing about Nostr, workflows or
  // matching. Same "dumb component, Store flows down, events flow up"
  // contract as cesium/EntityLayer.svelte.
  //
  // All state changes are dispatched as events, never called directly:
  // 'accept' / 'reject' (driver decision on the current offer), 'cancel'
  // (stop a still-running session), 'done' (dismiss a session that has
  // already reached a terminal status). Orchestrator wires these to
  // acceptLiveOffer/rejectLiveOffer/cancelActiveLiveSession/clearLiveSession, and
  // 'abort' / 'finish' / 'retry' (end a match, tell the other side).

  import { slide } from 'svelte/transition';
  import { createEventDispatcher } from 'svelte';
  import type { LiveRecord } from '../orchestrator/appStore';
  import { liveView } from './liveView';

  export let record: LiveRecord;
  /** The validated time in unix seconds (for "40 s ago"); 0 while it is not known. */
  export let now = 0;

  const dispatch = createEventDispatcher();

  $: view = liveView(record, now);
</script>

{#if view}
  <div class="live-overlay" transition:slide={{ duration: 250 }}>
    {#if view.title}
      <h3 class="title">{view.title}</h3>
    {/if}
    {#if view.message}
      <p class="message">{view.message}</p>
    {/if}
    {#if view.indicator}
      <div class="status-indicator">
        <div class="pulse-dot" class:provider={view.indicator.tone === 'driver'} />
        <span>{view.indicator.text}</span>
      </div>
    {/if}
    {#if view.hint}
      <p class="hint">{view.hint}</p>
    {/if}
    {#if view.notice}
      <p class="notice">{view.notice}</p>
    {/if}
    {#if view.reminder}
      <p class="hint">{view.reminder}</p>
    {/if}

    {#if view.card}
      <div class="match-card">
        <h4>{view.card.title}</h4>
        {#each view.details as detail}
          <p class="detail"><span class="label">{detail.label}</span> {detail.value}</p>
        {/each}
        <div class="actions">
          {#each view.buttons as button}
            <button class="btn {button.style}" on:click={() => dispatch(button.id)}>{button.label}</button>
          {/each}
        </div>
      </div>
    {:else}
      {#each view.details as detail}
        <p class="detail"><span class="label">{detail.label}</span> {detail.value}</p>
      {/each}
      {#if view.route}
        <div class="route">
          <div class="stop"><span class="label">Pickup</span><span class="coords">{view.route.pickup}</span></div>
          <div class="stop"><span class="label">Drop</span><span class="coords">{view.route.drop}</span></div>
        </div>
      {/if}
      {#if view.share}
        <p class="detail">{view.share.position}</p>
        {#if view.share.partnerPill}
          <p class="detail">{view.share.partnerPill}</p>
        {/if}
        {#if view.share.pillStatus}
          <p class="hint">{view.share.pillStatus}</p>
        {/if}
        {#if view.share.pills.length}
          <div class="pills">
            {#each view.share.pills as pill}
              <button class="pill" on:click={() => dispatch('pill', pill.id)}>{pill.label}</button>
            {/each}
          </div>
        {/if}
      {/if}
      {#if view.safety}
        <div class="safety">
          <p class="warning">
            ⚠️ For your safety, keep a Dashcam-style recording app running for the whole ride and confirm each other's ID before you start.
          </p>
          <p class="warning">⚠️ If you feel threatened at any point, call the police immediately.</p>
        </div>
      {/if}
      {#each view.buttons as button}
        <button class="btn {button.style}" on:click={() => dispatch(button.id)}>{button.label}</button>
      {/each}
    {/if}
  </div>
{/if}

<style>
  .live-overlay {
    position: fixed;
    left: 50%;
    bottom: 5.5em;
    transform: translateX(-50%);
    z-index: 30;
    width: min(22em, calc(100vw - 2em));
    padding: 1.1em 1.3em;
    background: var(--glass-bg);
    backdrop-filter: var(--glass-blur);
    -webkit-backdrop-filter: var(--glass-blur);
    border: var(--glass-border);
    border-radius: var(--glass-radius);
    color: #fff;
    font: 0.85em -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4);
  }

  @media (max-width: 700px) {
    .live-overlay {
      top: 5px;
      bottom: auto;
      left: 5px;
      transform: none;

      width: calc(100vw - 10px);
      max-width: none;
      box-sizing: border-box;
    }
  }

  .title {
    margin: 0 0 0.6em;
    font-size: 1.1em;
  }

  .message,
  .hint {
    margin: 0 0 0.8em;
    color: rgba(255, 255, 255, 0.75);
  }

  .pills {
    display: flex;
    flex-wrap: wrap;
    gap: 0.4em;
    margin: 0.4em 0 0.8em;
  }

  .pill {
    padding: 0.35em 0.8em;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.3);
    background: rgba(255, 255, 255, 0.08);
    color: inherit;
    font: inherit;
    cursor: pointer;
  }

  .notice {
    margin: 0 0 0.8em;
    color: #ffd27a;
  }

  .status-indicator {
    display: flex;
    align-items: center;
    gap: 0.6em;
    margin-bottom: 1em;
  }

  .pulse-dot {
    width: 0.7em;
    height: 0.7em;
    border-radius: 50%;
    background: #8fb0ff;
    animation: pulse 1.4s ease-in-out infinite;
  }

  .pulse-dot.provider {
    background: #2ae9c9;
  }

  @keyframes pulse {
    0%, 100% { opacity: 1; transform: scale(1); }
    50% { opacity: 0.4; transform: scale(0.7); }
  }

  .match-card {
    background: rgba(255, 255, 255, 0.04);
    border-radius: 0.8em;
    padding: 0.9em 1em;
  }

  .match-card h4 {
    margin: 0 0 0.6em;
  }

  .detail {
    margin: 0 0 0.4em;
  }

  .label {
    color: rgba(255, 255, 255, 0.55);
    margin-right: 0.4em;
  }

  .route {
    display: flex;
    flex-direction: column;
    gap: 0.6em;
    margin-bottom: 1em;
  }

  .stop {
    display: flex;
    justify-content: space-between;
    gap: 1em;
  }

  .coords {
    font-variant-numeric: tabular-nums;
    color: rgba(255, 255, 255, 0.8);
  }

  .safety {
    background: rgba(255, 107, 107, 0.08);
    border: 1px solid rgba(255, 107, 107, 0.25);
    border-radius: 0.7em;
    padding: 0.7em 0.9em;
    margin-bottom: 1em;
  }

  .warning {
    margin: 0 0 0.4em;
    font-size: 0.9em;
    color: #ffb3b3;
  }

  .warning:last-child {
    margin-bottom: 0;
  }

  .actions {
    display: flex;
    gap: 0.7em;
    margin-top: 0.9em;
  }

  .btn {
    flex: 1;
    border: none;
    border-radius: 999px;
    padding: 0.55em 1em;
    font-weight: 600;
    font-size: 1em;
    cursor: pointer;
  }

  .btn.primary {
    background: linear-gradient(90deg, #335bf4, #2ae9c9);
    color: #0b0b0d;
  }

  .btn.danger {
    background: transparent;
    border: 1px solid #ff6b6b;
    color: #ff6b6b;
  }

  .btn.primary:hover,
  .btn.primary:focus-visible,
  .btn.danger:hover,
  .btn.danger:focus-visible {
    filter: brightness(1.08);
  }
</style>
