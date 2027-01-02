<script lang="ts">
  import { onMount, onDestroy } from "svelte";

  import HexMenu from "./HexMenu.svelte";
  import Cesium from "./Cesium.svelte";
  import OverlayLayer from "./OverlayLayer.svelte";
  import { startOrchestrator } from "./Orchestrator";
  import FirstStart from "./onboarding/FirstStart.svelte";
    import { claimWindow, handLinkOver, takeHandedLink, parseDeepLinkPath } from "./shared/windowLock";
  import { shell, androidShell, reportStarted } from "./shared/shell";
  import { loadLiveSession } from "./live/liveSessionStore";
  import { checkFirstStart, isSet, loadDeviceMemos } from "./orchestrator/deviceStore";
  import { appStore, isLive, offerLink, openTour, receiveLink, type AppState, type DeepLink } from "./orchestrator/appStore";
  import { ONBOARDING_STEPS } from "./onboarding/steps";

  // App.svelte starts the app, in one line of steps (`start()` below), each waiting for the one before:
  //   1. one window runs the app (shared/windowLock.ts), the device memos are loaded;
  //   2. in an app shell: the question about the key (FirstStart), answered;
  //   3. the splash, until ENTER is tapped;
  //   4. the first time on this device: the spotlight tour (onboarding/Onboarding.svelte, shown by the OverlayLayer
  //      while `$appStore.tour`), until it is closed. "Let's go" and "Skip" both count as "seen": one remembered flag;
  //   5. the links: the one in the address and the ones other windows hand over.
  // Links come in only at the end, so the tour never sits on top of a listing, and nothing else in the app has to know
  // about the order. Once ENTER is tapped, the workspace is the HexMenu, the globe, the OverlayLayer (every other
  // thing on screen) and the Orchestrator; they talk through the Store.

  let showPicture = true;
  let stopOrchestrator: (() => void) | null = null;

  const quote =
    '"You never change things by fighting the existing reality. To change something, build a new model that makes the existing model obsolete." Buckminster Fuller';

  /** Set while the splash waits for ENTER: a tap before that does nothing. */
  let enter: (() => void) | null = null;

  /** Resolves once the Store says `done`. */
  function until(done: (state: AppState) => boolean): Promise<void> {
    return new Promise((resolve) => {
      const off = appStore.subscribe((state) => {
        if (!done(state)) return;
        resolve();
        setTimeout(() => off());
      });
    });
  }

  // ─── One window runs the app (shared/windowLock.ts) ─────────────────
  //
  // `elsewhere`: another window of this browser runs it; this one only says where to go.
  let elsewhere = '';

  const OPEN_ELSEWHERE = 'Cloud Atlas OS is already open in another window. Please go back to it.';
  const NO_LINKS_ELSEWHERE = 'Cloud Atlas OS is already open in another window. You can’t open links while live.';
  const LINK_HANDED_OVER = 'The link will open in your other window. You can close this one and go back there.';

  // The app around the page learns who this is, when a LIVE ride runs (no update is taken then) and when its last
  // message still waits (the Android app stays awake for both).
  $: if ($appStore.ownPubkey) shell()?.identify($appStore.ownPubkey);
  $: ride = isLive($appStore.live?.status);
  $: rideSending = $appStore.rideSending;
  $: androidShell()?.live(ride, rideSending);

  async function startAsSecondWindow(link: DeepLink | null) {
    // The running window stores its ride: asked there, not at the window, which may be asleep.
    const running = !!link && isLive((await loadLiveSession())?.status);
    if (!link) elsewhere = OPEN_ELSEWHERE;
    else if (running) elsewhere = NO_LINKS_ELSEWHERE;
    else {
      handLinkOver(window.location.pathname);
      elsewhere = LINK_HANDED_OVER;
    }
  }

  // A link another window has left: asked about with Yes or No (Notices.svelte), unless a ride runs.
  function collectHandedLink() {
    const path = takeHandedLink();
    const link = path === null ? null : parseDeepLinkPath(path);
    if (link) offerLink(link);
  }

  async function start() {
    const link = parseDeepLinkPath(window.location.pathname);
    if (!(await claimWindow())) {
      await startAsSecondWindow(link);
      return;
    }
    await loadDeviceMemos();
    if (shell()) {
      await checkFirstStart();
      await until((state) => !state.firstStart);
    }
    await new Promise<void>((resolve) => (enter = resolve));
    enter = null;
    showPicture = false;
    stopOrchestrator = startOrchestrator();
    if (!isSet('onboardingDone')) {
      openTour({ steps: ONBOARDING_STEPS, align: 'center', flag: 'onboardingDone' });
      await until((state) => !state.tour);
    }
    // A link left before this page was (re)loaded, then the one in the URL.
    collectHandedLink();
    if (link) receiveLink(link);
    window.addEventListener('storage', collectHandedLink);
    document.addEventListener('visibilitychange', collectHandedLink);
  }

  onMount(() => {
    // First of all, before the key question and ENTER: the app around the page keeps this version from now on.
    reportStarted();
    void start();
  });

  onDestroy(() => {
    stopOrchestrator?.();
    window.removeEventListener('storage', collectHandedLink);
    document.removeEventListener('visibilitychange', collectHandedLink);
  });
</script>

<div class="app-container">
{#if $appStore.firstStart}
  <FirstStart />
{/if}

{#if showPicture}
  <div class="picture-container" class:waiting={!!elsewhere} on:click={() => enter?.()}>
    <video
      autoplay
      loop
      muted
      playsinline
      poster="./cloudatlas8kzip.jpg"
      class="picture"
    >
      <source src="./cloudatlas8kzip.mp4" type="video/mp4" />
    </video>

    <div class="overlay"></div>

    {#if elsewhere}
      <!-- A second window stays on this picture: it only says where to go. -->
      <div class="quote elsewhere">{elsewhere}</div>
    {:else}
      <div class="quote">{quote}</div>

      <div class="enter-text animated-gradient">ENTER</div>

      <div class="twpg-text under-enter animated-gradient">
        THE WORLD PEACE GAME
      </div>
    {/if}
  </div>
{:else}
  <div class="workspace">

    <div class="background-layer">
      <HexMenu />
    </div>

    <!-- The globe sits between the hex background and the menu hexagons. -->
    <div class="cesium-layer">
      <Cesium />
    </div>

    <OverlayLayer />

  </div>
{/if}
</div>

<style>
  :global(html),
  :global(body),
  :global(#app) {
    margin: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
  }

  /* The frame keeps the safety distance. translateZ makes it the containing block
     of fixed elements too, so every component starts at 0. It clips nothing. */
  /* The safety distance to the display edge. Controls keep it, backgrounds bleed over it. */
  :global(:root) {
    --safe-top: calc(10px + env(safe-area-inset-top, 0px));
    --safe-right: calc(10px + env(safe-area-inset-right, 0px));
    --safe-bottom: calc(10px + env(safe-area-inset-bottom, 0px));
    --safe-left: calc(10px + env(safe-area-inset-left, 0px));
    --safe: var(--safe-top) var(--safe-right) var(--safe-bottom) var(--safe-left);
    --bleed: calc(-1 * var(--safe-top)) calc(-1 * var(--safe-right))
      calc(-1 * var(--safe-bottom)) calc(-1 * var(--safe-left));
  }

  .app-container {
    position: fixed;
    inset: var(--safe);
    transform: translateZ(0);
  }

  /* Every dimmed layer behind a dialog: painted to the display edge (under the transparent
     border), its content box stays inside the safety distance. */
  .app-container :global(.backdrop),
  .app-container :global(.link-backdrop) {
    inset: var(--bleed) !important; /* over the windows' own inset: 0 */
    border: solid transparent;
    border-width: var(--safe);
  }

  .workspace {
    position: fixed;
    inset: 0;
  }

  .background-layer {
    position: absolute;
    inset: 0;
  }

  .background-layer > :global(*) {
    width: 100%;
    height: 100%;
  }

  /* The globe is centered in this box. The box starts at the display edge and is larger than the screen, so the
     globe's middle lies at --globe-x in landscape (set by HexMenu.svelte) and two thirds down in portrait. z-index 5:
     above the hex background (HexGrid 2), below the menu hexagons (.hexmenu 10). Isolated, so Cesium's own z-indexes
     cannot leak out. What the Overlay Layer puts on the globe's middle (the loading bar, the notice of the location
     dialog) uses the same place. */
  .cesium-layer {
    position: absolute;
    top: calc(-1 * var(--safe-top));
    left: calc(-1 * var(--safe-left));
    z-index: 5;
    isolation: isolate;
    width: calc(2 * (var(--globe-x) + var(--safe-left)));
    height: calc(100% + var(--safe-top) + var(--safe-bottom));
  }

  @media (orientation: portrait) {
    .cesium-layer {
      width: calc(100% + var(--safe-left) + var(--safe-right));
      height: calc(133.3333% + 2 * var(--safe-top));
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Startup screen                                                         */
  /* ---------------------------------------------------------------------- */

  .picture-container {
    display: flex;
    align-items: center;
    justify-content: center;
    flex-direction: column;
    text-align: center;
    background-color: #000;
    height: 100%;
    width: 100%;
    position: relative;
    container-type: inline-size;
  }

  .picture {
    position: fixed;
    top: calc(-1 * var(--safe-top));
    left: calc(-1 * var(--safe-left));
    width: 100vw;
    height: 100dvh;
    object-fit: cover;
    z-index: 1;
    cursor: pointer;
  }

  .picture-container.waiting .picture {
    cursor: default;
  }

  .overlay {
    position: fixed;
    inset: var(--bleed);
    background: radial-gradient(
      ellipse at center,
      rgba(0, 0, 0, 0.2),
      rgba(0, 0, 0, 0.7)
    );
    z-index: 2;
    pointer-events: none;
  }

  .quote {
    margin-top: 2em;
    font-size: 1.5em;
    font-style: italic;
    color: white;
    z-index: 3;
    max-width: 90%;
  }

  .quote.elsewhere {
    font-style: normal;
  }

  .enter-text {
    position: absolute;
    top: 33%;
    left: 0;
    right: 0;
    transform: translateY(-50%);
    font-size: 30cqw;
    line-height: 1.2;
    cursor: pointer;
    z-index: 4;
    pointer-events: none;
  }

  .twpg-text.under-enter {
    position: absolute;
    top: calc(33% + 18cqw);
    left: 0;
    right: 0;
    font-size: 7cqw;
    white-space: nowrap;
    z-index: 4;
    pointer-events: none;
  }

  .animated-gradient {
    background: linear-gradient(
      -45deg,
      #ee7752,
      #e73c7e,
      #23a6d5,
      #23d5ab
    );
    background-size: 400% 400%;
    animation:
      gradientBG 5s ease infinite,
      pulse 10s infinite;
    background-clip: text;
    -webkit-background-clip: text;
    -webkit-text-fill-color: transparent;
  }

  @keyframes pulse {
    0% {
      opacity: 1;
    }

    50% {
      opacity: 0;
    }

    100% {
      opacity: 1;
    }
  }

  @keyframes gradientBG {
    0% {
      background-position: 0% 50%;
    }

    50% {
      background-position: 100% 50%;
    }

    100% {
      background-position: 0% 50%;
    }
  }

  /* Portrait */
  @media (orientation: portrait) {
    .picture-container {
      background: black;
      justify-content: center;
      align-items: center;
    }

    .picture {
      object-fit: contain;
      background-color: rgba(255, 255, 255, 0.97);
    }

    .quote {
      color: black;
      position: absolute;
      bottom: 10%;
      font-size: 1.1em;
      padding: 0 1em;
      text-align: center;
      max-width: 90%;
      z-index: 3;
    }

    .enter-text {
      position: relative;
      top: auto;
      transform: none;
    }

    .twpg-text.under-enter {
      position: relative;
      top: auto;
      transform: none;
    }
  }

  /* Landscape: the quote and THE WORLD PEACE GAME share one middle line and take turns. Both animations
     get their names here, so they start together, also after the device is turned. */
  @media (orientation: landscape) {
    .enter-text,
    .twpg-text.under-enter {
      animation:
        gradientBG 5s ease infinite,
        turnOut 10s infinite;
    }

    .quote:not(.elsewhere) {
      position: absolute;
      top: calc(33% + 23.25cqw); /* the middle of THE WORLD PEACE GAME: its top + half a 7cqw line */
      left: 0;
      right: 0;
      transform: translateY(-50%);
      margin: 0;
      max-width: none;
      font-style: normal;
      animation: turnIn 10s infinite;
    }
  }

  @keyframes turnOut {
    0%, 100% {
      opacity: 1;
    }

    50% {
      opacity: 0;
    }
  }

  @keyframes turnIn {
    0%, 100% {
      opacity: 0;
    }

    50% {
      opacity: 1;
    }
  }
</style>
