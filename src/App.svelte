<script lang="ts">
  import { onMount, onDestroy } from "svelte";

  import HexMenu from "./HexMenu.svelte";
  import Cesium from "./Cesium.svelte";
  import OverlayLayer from "./OverlayLayer.svelte";
  import Orchestrator from "./Orchestrator.svelte";
  import FirstStart from "./onboarding/FirstStart.svelte";
  import { exportNsec, firstStartStep, getKeypair, restoreKey } from "./orchestrator/keyManager";
  import { claimWindow, handLinkOver, takeHandedLink, parseDeepLinkPath } from "./shared/windowLock";
  import { shell } from "./shared/shell";
  import { loadLiveSession } from "./live/liveSessionStore";
  import { isSet, loadDeviceMemos } from "./orchestrator/deviceStore";
  import { appStore, isLive, offerLink, openAppTour, receiveLink, type DeepLink } from "./orchestrator/appStore";

  // App.svelte only starts the app: the splash, the question about the key
  // (FirstStart), the window lock and the link in the address. Once ENTER is
  // tapped, the workspace is the HexMenu, the globe, the OverlayLayer (every
  // other thing on screen) and the Orchestrator; they talk through the Store.

  let showPicture = true;

  const quote =
    '"You never change things by fighting the existing reality. To change something, build a new model that makes the existing model obsolete." Buckminster Fuller';

  function enterApp() {
    if (role !== 'main') return;
    showPicture = false;

    startOnboardingIfFirstRun();
  }

  // First-run spotlight tour (onboarding/Onboarding.svelte, shown by the
  // OverlayLayer while `$appStore.appTour`). "Let's go" and "Skip" both close
  // it, and both count as "seen": one remembered flag (deviceStore.ts).
  //
  // Also shown on a deep link (/move/abc123): the link waits and opens
  // when the tour is closed, so the tour never sits on top of the listing.
  function startOnboardingIfFirstRun() {
    if (!isSet('onboardingDone')) openAppTour();
  }

  // ─── First start in an app shell (Android, Windows): before the splash ───
  //
  // What to ask is decided by keyManager.ts: no key yet ('choose'), a key not backed up yet ('backup'), or nothing.
  // The app (and with it the Orchestrator, which would create a key) starts only after the splash.
  let firstStart: 'choose' | 'backup' | null = null;
  let firstStartError: 'invalid' | 'failed' | null = null;

  // Creates the key, then asks the person to back it up. If the key cannot be saved, the question stays and says why.
  async function startFresh() {
    try {
      await getKeypair();
      firstStartError = null;
      firstStart = 'backup';
    } catch (error) {
      console.warn('[app] Could not create the key:', error);
      firstStartError = 'failed';
    }
  }

  async function useOwnKey(e: CustomEvent<{ input: string }>) {
    const outcome = await restoreKey(e.detail.input);
    firstStartError = outcome === 'ok' ? null : outcome;
    if (outcome === 'ok') firstStart = null;
  }

  // ─── One window runs the app (shared/windowLock.ts) ─────────────────
  //
  // 'other': another window of this browser runs it; this one only says where to go.
  let role: 'checking' | 'main' | 'other' = 'checking';
  let elsewhere = '';

  const OPEN_ELSEWHERE = 'Cloud Atlas OS is already open in another window. Please go back to it.';
  const NO_LINKS_ELSEWHERE = 'Cloud Atlas OS is already open in another window. You can’t open links while live.';
  const LINK_HANDED_OVER = 'The link will open in your other window. You can close this one and go back there.';

  // The app around the page learns who this is and when a LIVE ride runs (no update is taken then).
  $: if ($appStore.ownPubkey) shell()?.identify($appStore.ownPubkey);
  $: shell()?.live(isLive($appStore.live?.status));

  async function startAsSecondWindow(link: DeepLink | null) {
    // The running window stores its ride: asked there, not at the window, which may be asleep.
    const running = !!link && isLive((await loadLiveSession())?.status);
    if (!link) elsewhere = OPEN_ELSEWHERE;
    else if (running) elsewhere = NO_LINKS_ELSEWHERE;
    else {
      handLinkOver(window.location.pathname);
      elsewhere = LINK_HANDED_OVER;
    }
    role = 'other';
  }

  // A link another window has left: asked about with Yes or No (Notices.svelte), unless a ride runs.
  function collectHandedLink() {
    const path = takeHandedLink();
    const link = path === null ? null : parseDeepLinkPath(path);
    if (link) offerLink(link);
  }

  onMount(async () => {
    const link = parseDeepLinkPath(window.location.pathname);
    if (!(await claimWindow())) {
      await startAsSecondWindow(link);
      return;
    }
    // Before `role` is 'main': ENTER does nothing until then, so no hint can ask for a memo that is not loaded yet.
    await loadDeviceMemos();
    if (shell()) firstStart = await firstStartStep();
    role = 'main';
    // A link left before this page was (re)loaded, then the one in the URL.
    collectHandedLink();
    if (link) receiveLink(link);
    window.addEventListener('storage', collectHandedLink);
    document.addEventListener('visibilitychange', collectHandedLink);
  });

  onDestroy(() => {
    window.removeEventListener('storage', collectHandedLink);
    document.removeEventListener('visibilitychange', collectHandedLink);
  });
</script>

<div class="app-container">
{#if firstStart}
  <FirstStart
    step={firstStart}
    loadNsec={exportNsec}
    importError={firstStartError}
    on:fresh={startFresh}
    on:restore={useOwnKey}
    on:done={() => (firstStart = null)}
    on:reset={() => (firstStartError = null)}
  />
{/if}

{#if showPicture}
  <div class="picture-container" class:waiting={role === 'other'} on:click={enterApp}>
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

    {#if role === 'other'}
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

    <Orchestrator />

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

  .app-container {
    height: 100dvh;
    width: 100vw;
    box-sizing: border-box;
  }

  .workspace {
    position: fixed;
    inset: 0;
    overflow: hidden; /* the globe layer is wider (or taller) than the screen */

    /* Distance of every corner button (MissionTV top right, About bottom
       left, My location bottom right; see CornerButtons.svelte) from the
       screen edge. The top/bottom edges add their safe-area inset on top
       of it. */
    --edge-gap: 10px;
  }

  .background-layer {
    position: absolute;
    inset: 0;
  }

  .background-layer > :global(*) {
    width: 100%;
    height: 100%;
  }

  /* The globe is centered in this box, and the box is a third
     larger than the screen and starts at its edge, so the centre of the globe sits two thirds across (two thirds down
     in portrait). z-index 5: above the hex background (HexGrid 2), below the menu hexagons (.hexmenu 10). Isolated, so
     Cesium's own z-indexes cannot leak out. What the Overlay Layer puts on the globe's middle (the loading bar, the
     tooltip, the notice of the location dialog) uses the same two thirds. */
  .cesium-layer {
    position: absolute;
    top: 0;
    left: 0;
    z-index: 5;
    isolation: isolate;
    width: 133.3333%;
    height: 100%;
  }

  @media (orientation: portrait) {
    .cesium-layer {
      width: 100%;
      height: 133.3333%;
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
    height: 100dvh;
    width: 100vw;
    position: relative;
    overflow: hidden;
  }

  .picture {
    position: absolute;
    top: 0;
    left: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
    z-index: 1;
    cursor: pointer;
  }

  .picture-container.waiting .picture {
    cursor: default;
  }

  .overlay {
    position: absolute;
    top: 0;
    left: 0;
    width: 100%;
    height: 100%;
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
    left: 50%;
    transform: translate(-50%, -50%);
    width: 100%;
    text-align: center;
    font-size: 30vw;
    line-height: 1.2;
    cursor: pointer;
    z-index: 4;
    pointer-events: none;
  }

  .twpg-text.under-enter {
    position: absolute;
    top: calc(33% + 18vw);
    left: 50%;
    transform: translateX(-50%);
    font-size: 4.3vw;
    width: fit-content;
    max-width: 100%;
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

  /* Mobile Layout */
  @media (max-width: 768px) {
    .picture-container {
      background: black;
      justify-content: center;
      align-items: center;
      padding-top: env(safe-area-inset-top, 0px);
      padding-bottom: env(safe-area-inset-bottom, 0px);
    }

    .picture {
      object-fit: contain;
      background-color: rgba(255, 255, 255, 0.97);
    }

    .quote {
      color: black;
      position: absolute;
      bottom: calc(10% + env(safe-area-inset-bottom, 0px));
      font-size: 1.1em;
      padding: 0 1em;
      text-align: center;
      max-width: 90%;
      z-index: 3;
    }

    .enter-text {
      position: relative;
      top: auto;
      left: auto;
      transform: none;
      font-size: 30vw;
    }

    .twpg-text.under-enter {
      position: relative;
      top: auto;
      left: auto;
      transform: none;
      font-size: 7vw;
    }
  }

  /* Very small screens (under 400px) */
  @media (max-width: 400px) {
    .quote {
      font-size: 1em;
    }
  }
</style>
