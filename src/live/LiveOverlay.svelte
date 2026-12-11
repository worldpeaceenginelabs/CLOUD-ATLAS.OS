<script lang="ts">
  // src/live/LiveOverlay.svelte
  //
  // Presentational-only Rider/Driver UI for the currently active LIVE
  // session. It draws what liveView() (liveView.ts) returns for the record
  // liveRuntime.ts publishes ($appStore.live, passed straight through) and
  // decides nothing itself: no texts per state, no logic about who sees what.
  // It never touches the Store and knows nothing about Nostr, workflows or
  // matching. Same "dumb component, Store flows down, events flow up"
  // contract as cesium/EntityLayer.svelte.
  //
  // All state changes are dispatched as events, never called directly:
  // 'accept' / 'reject' (driver decision on the current offer), 'cancel'
  // (stop a still-running session), 'done' (the "Close" of a session that is
  // over), 'again', 'pill', and 'abort' / 'finish' (end a match; only
  // dispatched after the person confirmed here, "Back" changes nothing).
  // The Orchestrator passes each one on to liveRuntime.ts (tap).

  import { slide } from 'svelte/transition';
  import { createEventDispatcher } from 'svelte';
  import type { LiveRecord } from '../orchestrator/appStore';
  import { liveView } from './liveView';

  export let record: LiveRecord;
  /** The validated time in unix seconds (for "40 s ago"); 0 while it is not known. */
  export let now = 0;

  const dispatch = createEventDispatcher();

  $: view = liveView(record, now);

  /** The question that is open. It closes by itself when the other side's end arrives. */
  let asking: 'abort' | 'finish' | null = null;
  $: if (record.status !== 'matched') asking = null;

  // Before the first trip to Maps a driver on Android is told how to keep this
  // app in front: in the background his position may stop being shared.
  // Remembered per device.
  const GUIDE_SEEN = 'live.mapsGuideSeen';
  // A tablet that asks for desktop sites calls itself Linux, with a touch screen.
  const isAndroid =
    /Android/i.test(navigator.userAgent) || (/Linux/i.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

  /** The maps link the guide is shown for; null while it is closed. */
  let guideFor: string | null = null;
  $: if (record.status !== 'matched') guideFor = null;

  function guideSeen(): boolean {
    try {
      return localStorage.getItem(GUIDE_SEEN) === '1';
    } catch {
      return false;
    }
  }

  function openMaps(event: MouseEvent, url: string) {
    if (!isAndroid || guideSeen()) return;
    event.preventDefault();
    guideFor = url;
  }

  function guideDone() {
    try {
      localStorage.setItem(GUIDE_SEEN, '1');
    } catch {
      // Without storage the guide simply comes again.
    }
    // Closed a moment later, so that the tapped link is still there to be followed.
    setTimeout(() => (guideFor = null));
  }

  function press(id: string) {
    if (view?.confirm && (id === 'abort' || id === 'finish')) asking = id;
    else dispatch(id);
  }

  function sure() {
    const id = asking;
    asking = null;
    if (id) dispatch(id);
  }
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
    {#if view.reminder && !view.share}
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
      {#if view.info}
        <p class="message">{view.info}</p>
      {/if}
      {#if view.share}
        {#if view.share.partnerPill}
          <p class="bubble">{view.share.partnerPill}</p>
        {/if}
        {#if view.navigate.length}
          <div class="navigate">
            {#each view.navigate as target}
              <a class="nav" href={target.url} target="_blank" rel="noopener noreferrer" on:click={(e) => openMaps(e, target.url)}>
                ➤ {target.label}
              </a>
            {/each}
          </div>
        {/if}
        {#if view.share.pills.length}
          <div class="pills">
            {#each view.share.pills as pill}
              <button class="pill" class:sent={pill.mark} on:click={() => dispatch('pill', pill.id)}>
                {pill.label}{pill.mark ? ` ${pill.mark}` : ''}
              </button>
            {/each}
          </div>
        {/if}
        {#if view.reminder}
          <p class="hint">{view.reminder}</p>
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
      {#if view.confirm}
        <div class="match-actions">
          {#each view.buttons as button}
            <button class="btn {button.style} {button.id}" on:click={() => press(button.id)}>{button.label}</button>
          {/each}
        </div>
      {:else}
        <div class="actions">
          {#each view.buttons as button}
            <button class="btn {button.style}" on:click={() => dispatch(button.id)}>{button.label}</button>
          {/each}
        </div>
      {/if}
    {/if}
  </div>

  {#if guideFor}
    <!-- A tap beside the dialog closes it. -->
    <div class="backdrop" role="presentation" on:click|self={() => (guideFor = null)}>
      <div class="dialog" role="dialog" aria-modal="true" aria-label="Keep your position shared">
        <h3>Keep your position shared</h3>
        <ol class="steps">
          <li>In Maps tap <b>Directions</b>, then <b>Start</b></li>
          <li>Press the <b>Home</b> button. Maps shrinks into a small window</li>
          <li>Open this app again</li>
        </ol>
        <p class="hint">No small window? Allow picture-in-picture for Google Maps in your phone settings.</p>
        <div class="actions">
          <a class="btn primary" href={guideFor} target="_blank" rel="noopener noreferrer" on:click={guideDone}>Open Maps</a>
        </div>
      </div>
    </div>
  {/if}

  {#if asking && view.confirm?.[asking]}
    <div class="backdrop">
      <div class="dialog" role="dialog" aria-modal="true" aria-label={view.confirm[asking]?.title}>
        <h3>{view.confirm[asking]?.title}</h3>
        {#if view.confirm[asking]?.code}
          <p class="code">{view.confirm[asking]?.code}</p>
        {/if}
        <div class="actions">
          <button class="btn back" on:click={() => (asking = null)}>Back</button>
          <button class="btn {asking === 'abort' ? 'danger' : 'primary'}" on:click={sure}>Sure</button>
        </div>
      </div>
    </div>
  {/if}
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
    text-align: center;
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
    justify-content: center;
    gap: 0.5em;
    margin: 0 0 0.8em;
  }

  .pill.sent {
    border-color: #2ae9c9;
  }

  .bubble {
    margin: 0 0 0.8em;
    padding: 0.6em 0.9em;
    border-radius: 0.8em;
    background: rgba(255, 255, 255, 0.1);
    font-size: 1.1em;
  }

  .navigate {
    display: flex;
    justify-content: center;
    gap: 0.7em;
    margin: 0 0 1.8em;
  }

  .nav {
    flex: 1;
    max-width: 11em;
    border-radius: 999px;
    padding: 0.7em 1em;
    background: linear-gradient(90deg, #335bf4, #2ae9c9);
    color: #0b0b0d;
    font-weight: 600;
    text-decoration: none;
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
    justify-content: center;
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

  /* Both in the middle, as wide as each other. */
  .match-actions {
    display: flex;
    justify-content: center;
    gap: 0.7em;
  }

  .match-actions .btn {
    flex: 1;
    max-width: 11em;
  }

  .backdrop {
    position: fixed;
    inset: 0;
    z-index: 40;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 1em;
    background: rgba(0, 0, 0, 0.65);
  }

  .dialog {
    width: min(24em, 100%);
    padding: 1.4em;
    border-radius: 1.2em;
    background: #14181f;
    border: 1px solid rgba(255, 255, 255, 0.15);
    color: #fff;
    text-align: center;
    font: 1em -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
  }

  .dialog h3 {
    margin: 0;
    font-size: 1.15em;
  }

  .code {
    margin: 0.4em 0 0.2em;
    font-size: 4.5em;
    font-weight: 700;
    letter-spacing: 0.15em;
    font-variant-numeric: tabular-nums;
  }

  .steps {
    margin: 1em 0;
    padding-left: 1.4em;
    text-align: left;
    line-height: 1.5;
  }

  .steps li {
    margin-bottom: 0.5em;
  }

  a.btn {
    text-align: center;
    text-decoration: none;
  }

  .btn.back {
    background: transparent;
    border: 1px solid rgba(255, 255, 255, 0.35);
    color: #fff;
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
