<script lang="ts">
  // src/live/LiveOverlay.svelte
  //
  // Presentational-only Rider/Driver UI for the currently active LIVE
  // session. It draws what liveView() (liveView.ts) returns for what
  // liveRuntime.ts publishes ($appStore.live and liveStart, passed straight through) and
  // decides nothing itself: no texts per state, no logic about who sees what.
  // It never touches the Store and knows nothing about Nostr, workflows or
  // matching. Same "dumb component, Store flows down, events flow up"
  // contract as cesium/EntityLayer.svelte.
  //
  // All state changes are dispatched as events, never called directly:
  // 'accept' / 'reject' (driver decision on the current offer), 'cancel'
  // (stop a still-running session), 'done' (the "Close" of a session that is
  // over), 'again', 'pill', 'abort' / 'finish' (end a match) and 'block' (the
  // partner of a cancelled ride). The last three are only dispatched after the
  // person confirmed here, "Back" changes nothing.
  // The Orchestrator passes each one on to liveRuntime.ts (tap).

  import { slide } from 'svelte/transition';
  import { createEventDispatcher, onDestroy } from 'svelte';
  import type { LiveRecord, LiveStart } from '../orchestrator/appStore';
  import { liveView } from './liveView';
  import ModalHeader from '../shared/ModalHeader.svelte';

  /** Null while a ride from the menu has not started yet. */
  export let record: LiveRecord | null;
  export let start: LiveStart | null = null;
  /** No relay is connected. */
  export let offline = false;
  /** The validated time in unix seconds (for "40 s ago"); 0 while it is not known. */
  export let now = 0;

  const dispatch = createEventDispatcher();

  $: view = liveView(record, now, start, offline);

  /** The question that is open. It closes by itself when the screen no longer asks it (the other side's end arrives). */
  let asking: 'abort' | 'finish' | 'block' | null = null;
  $: if (asking && !view?.confirm?.[asking]) asking = null;

  // Before the first trip to Maps a driver on Android is told how to keep this
  // app in front: in the background his position may stop being shared.
  // Remembered per device.
  const GUIDE_SEEN = 'live.mapsGuideSeen';
  // A tablet that asks for desktop sites calls itself Linux, with a touch screen.
  const isAndroid =
    /Android/i.test(navigator.userAgent) || (/Linux/i.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

  /** The match, standing or frozen after its end, has its own look. */
  $: matchScreen = record?.status === 'matched' || record?.status === 'ended';

  /** The safety notes sit behind the shield next to the title. */
  let safetyOpen = false;
  $: if (record?.status !== 'matched') safetyOpen = false;

  /** The maps link the guide is shown for; null while it is closed. */
  let guideFor: string | null = null;
  $: if (record?.status !== 'matched') guideFor = null;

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

  // "Share Ride" opens the share menu of the phone (WhatsApp, SMS …); the copy button puts the same message on the
  // clipboard. Without a share menu on the device only the copy button is shown.
  const canShare = typeof navigator.share === 'function';

  function share(text: string) {
    // Closing the menu is no error; if sharing does not work, the copy button sits right beside it.
    navigator.share({ text }).catch(() => {});
  }

  /** The copy symbol is a check mark for a moment after the message went to the clipboard. */
  let copied = false;
  let copiedTimer: ReturnType<typeof setTimeout>;
  onDestroy(() => clearTimeout(copiedTimer));

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Not copied (no permission, no secure page): the check mark does not show.
      return;
    }
    copied = true;
    clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => (copied = false), 2000);
  }

  function press(id: string) {
    if (view?.confirm && (id === 'abort' || id === 'finish' || id === 'block')) asking = id;
    else dispatch(id);
  }

  function sure() {
    const id = asking;
    asking = null;
    if (id) dispatch(id);
  }
</script>

{#if view}
  <div class="live-overlay" class:matched={matchScreen} transition:slide={{ duration: 250 }}>
    <ModalHeader title="Live" />

    <div class="live-body">
    {#if view.title}
      <div class="title-row">
        <h3 class="title">{view.title}</h3>
        {#if view.safety}
          <button class="shield" aria-label="Safety information" aria-expanded={safetyOpen} on:click={() => (safetyOpen = !safetyOpen)}>
            <svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6l8-3z" />
              <path d="M12 8v4M12 16h.01" />
            </svg>
          </button>
        {/if}
      </div>
    {/if}
    {#if view.message}
      <p class="message">{view.message}</p>
    {/if}
    {#if view.indicator}
      <div class="status-indicator">
        <div class="pulse-dot" class:provider={view.indicator.tone === 'driver'} class:error={view.indicator.tone === 'error'} />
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
        {#if view.distances}
          <p class="detail">{view.distances}</p>
        {/if}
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
      {#if view.distances}
        <p class="detail">{view.distances}</p>
      {/if}
      {#each view.details as detail}
        <p class="detail"><span class="label">{detail.label}</span> {detail.value}</p>
      {/each}
      {#if view.info}
        <p class="message">{view.info}</p>
      {/if}
      {#if view.safety && safetyOpen}
        <div transition:slide={{ duration: 150 }}>
          {#if view.shareRide}
            <div class="share-row">
              {#if canShare}
                <button class="btn back" on:click={() => share(view.shareRide.text)}>Share Ride</button>
              {/if}
              <button class="btn back copy" class:alone={!canShare} aria-label="Copy Ride" on:click={() => copy(view.shareRide.text)}>
                <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  {#if copied}
                    <path d="M5 13l4 4L19 7" />
                  {:else}
                    <rect x="9" y="9" width="11" height="11" rx="2" />
                    <path d="M5 15V6a2 2 0 0 1 2-2h9" />
                  {/if}
                </svg>
                {#if !canShare}Copy Ride{/if}
              </button>
            </div>
            <p class="share-note">{view.shareRide.note}</p>
          {/if}
          <div class="safety">
            <p class="warning check">
              ⚠️ Before you start, compare the plate on the vehicle with the plate shown in the app, and compare the Match Code with each other. Both must match.
            </p>
            <p class="warning">
              ⚠️ If something feels unsafe, trust your instincts. Cancel the ride, then block the other person so you are not matched again, and look for a new match. No ride is worth a risk.
            </p>
            <p class="warning">
              ⚠️ If you decide to go ahead anyway, for example because you cannot wait for another match, take precautions: keep a dashcam-style recording app running for the whole ride and confirm each other's ID before you start. Meet exactly at the pickup point shown in the app, so your shared route matches the real meeting place.
            </p>
            <p class="warning">⚠️ If you feel threatened at any point, call the police immediately.</p>
          </div>
        </div>
      {/if}
      {#if view.share}
        {#if view.share.partnerPill}
          <p class="bubble">{view.share.partnerPill}</p>
        {/if}
        {#if view.navigate.length}
          <div class="navigate">
            {#each view.navigate as target}
              <a class="nav" href={target.url} target="_blank" rel="noopener noreferrer" on:click={(e) => openMaps(e, target.url)}>
                <span class="nav-label">
                  <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M3 11l18-8-8 18-2-8-8-2z" />
                  </svg>
                  {target.label}
                </span>
                <small>Open in Maps</small>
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
      {#if record?.status === 'matched'}
        <div class="match-actions">
          {#each view.buttons as button}
            <button class="btn {button.style} {button.id}" on:click={() => press(button.id)}>{button.label}</button>
          {/each}
        </div>
      {:else}
        <div class="actions">
          {#each view.buttons as button}
            <button class="btn {button.style}" on:click={() => press(button.id)}>{button.label}</button>
          {/each}
        </div>
      {/if}
    {/if}
    </div>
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
          <button class="btn {asking === 'finish' ? 'primary' : 'danger'}" on:click={sure}>Sure</button>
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
    width: min(22em, var(--modal-max-width));
    max-height: calc(100dvh - 5.5em - var(--modal-gap) - env(safe-area-inset-top, 0px));
    background: var(--glass-bg);
    backdrop-filter: var(--glass-blur);
    -webkit-backdrop-filter: var(--glass-blur);
    border: var(--glass-border);
    border-radius: var(--glass-radius);
    color: #fff;
    font: 0.85em -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4);
    text-align: center;

    /* Column: the header stays put, only .live-body scrolls. */
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }

  .live-body {
    flex: 1 1 auto;
    min-height: 0; /* required, otherwise a flex child cannot scroll */
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 1.1em 1.3em;
  }

  /* On a phone the card takes the half that is not the map. */
  @media (max-width: 700px) {
    .live-overlay {
      top: calc(var(--modal-gap) + env(safe-area-inset-top, 0px));
      bottom: auto;
      left: 50%;
      width: var(--modal-max-width);
      max-width: none;
      max-height: calc(50dvh - var(--modal-gap) - env(safe-area-inset-top, 0px));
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

  .pulse-dot.error {
    flex-shrink: 0;
    background: #ff6b6b;
    animation: none;
  }

  @keyframes pulse {
    0%, 100% { opacity: 1; transform: scale(1); }
    50% { opacity: 0.4; transform: scale(0.7); }
  }

  .title-row {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.3em;
  }

  .shield {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 44px;
    height: 44px;
    margin: -10px 0;
    padding: 0;
    border: none;
    background: transparent;
    color: #ff8f8f;
    cursor: pointer;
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

  .warning.check {
    color: #fff;
  }

  .share-note {
    margin: 0 0 1em;
    font-size: 0.9em;
    color: #fff;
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

  /* The match screen: big targets, one column of blocks with equal gaps. It
     has to fit the half of a phone that is not the map. */
  .live-overlay.matched {
    /* Dark glass: the blur of the rest of the app, but dark enough to read in sunlight. */
    background: rgba(14, 18, 25, 0.85);
    border-radius: 22px;
  }

  .matched .live-body {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 14px 14px 12px;
  }

  .matched .live-body > * {
    flex-shrink: 0;
  }

  .matched .title-row .title {
    margin: 0;
    font-size: 22px;
    letter-spacing: -0.02em;
  }

  .matched .message,
  .matched .status-indicator,
  .matched .notice,
  .matched .safety {
    margin: 0;
  }

  .share-row {
    display: flex;
    gap: 0.5em;
    margin-bottom: 0.6em;
  }

  .share-row .copy {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.5em;
  }

  /* Next to "Share Ride" the copy button is only its symbol. */
  .share-row .copy:not(.alone) {
    flex: 0 0 auto;
  }

  /* Directly under the title. */
  .matched .message {
    margin-top: -8px;
    font-size: 14px;
    color: rgba(255, 255, 255, 0.75);
  }

  .matched .hint {
    margin: 0;
    font-size: 12px;
    color: rgba(255, 255, 255, 0.75);
  }

  .bubble {
    margin: 0;
    padding: 9px 14px;
    border-radius: 14px;
    background: rgba(255, 255, 255, 0.1);
    font-size: 16px;
  }

  .navigate,
  .pills,
  .match-actions,
  .matched .actions {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
    margin: 0;
  }

  /* An odd one out takes the whole row. */
  .pills > :last-child:nth-child(odd),
  .matched .actions > :last-child:nth-child(odd) {
    grid-column: 1 / -1;
  }

  .nav {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 2px;
    min-height: 60px;
    border-radius: 16px;
    background: rgba(255, 255, 255, 0.1);
    color: #fff;
    font-size: 16px;
    font-weight: 600;
    text-decoration: none;
  }

  .nav:first-child {
    background: linear-gradient(90deg, #335bf4, #2ae9c9);
    color: #06080c;
  }

  .nav-label {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .nav small {
    font-size: 12px;
    font-weight: 400;
  }

  .matched .pill {
    min-height: 44px;
    padding: 0 8px;
    border-color: rgba(255, 255, 255, 0.25);
    background: transparent;
    color: #e6e9ef;
    font-size: 15px;
    font-weight: 500;
  }

  .matched .pill.sent {
    border-color: #2ae9c9;
    background: rgba(0, 0, 0, 0.55);
    color: #2ae9c9;
  }

  .matched .btn {
    min-height: 48px;
    border-radius: 16px;
    font-size: 16px;
  }

  .match-actions {
    margin-top: 4px;
  }

  .match-actions .btn.finish {
    background: rgba(255, 255, 255, 0.1);
    color: #fff;
  }
</style>
