<script lang="ts">
  import { onMount, onDestroy } from "svelte";

  import HexMenu from "./HexMenu.svelte";
  import LiveDiag from './live/LiveDiag.svelte'; // DIAG
  import Cesium from "./Cesium.svelte";
  import OverlayLayer from "./OverlayLayer.svelte";
  import EntityLayer from "./cesium/EntityLayer.svelte";
  import LiveLayer from "./cesium/LiveLayer.svelte";
  import { location } from "./cesium/api";
  import { liveMap } from "./live/liveView";
  import Orchestrator from "./Orchestrator.svelte";
  import { DOMAINS } from "./hexmenu/domains";
  import type { DeepLink } from "./orchestrator/appStore";
  import MissionTV from "./missions/MissionTV.svelte";
  import About from "./shared/About.svelte";
  import ModalHeader from "./shared/ModalHeader.svelte";
  import ProgressBar from "./shared/ProgressBar.svelte";
  import Onboarding from "./onboarding/Onboarding.svelte";
  import type { TourView, TourMenu } from "./onboarding/steps";
  import FirstStart from "./onboarding/FirstStart.svelte";
  import { exportNsec, firstStartStep, getKeypair, restoreKey } from "./orchestrator/keyManager";
  import { claimWindow, handLinkOver, takeHandedLink } from "./shared/windowLock";
  import { shell } from "./shared/shell";
  import { loadLiveSession } from "./live/liveSessionStore";
  import { isSet, loadDeviceMemos, remember } from "./orchestrator/deviceStore";

  import {
    appStore,
    type MissionLocation,
    type MissionLanes
  } from "./orchestrator/appStore";

  let tooltip = null;

  let showPicture = true;

  const quote =
    '"You never change things by fighting the existing reality. To change something, build a new model that makes the existing model obsolete." Buckminster Fuller';

  function enterApp() {
    if (role !== 'main') return;
    showPicture = false;

    startOnboardingIfFirstRun();

    requestAnimationFrame(() => {
      setupWorkspaceObserver();
    });
  }

  // First-run spotlight tour (onboarding/Onboarding.svelte). Same contract as
  // About / MissionTV — App.svelte only knows whether it's open; the
  // component owns its chrome and dispatches `close`. "Let's go" and
  // "Skip" both close it, and both count as "seen": one remembered
  // flag (deviceStore.ts).
  //
  // Also shown on a deep link (/move/abc123): the link waits and opens
  // when the tour is closed, so the tour never sits on top of the listing.
  let onboardingOpen = false;
  // What the tour wants HexMenu to show and keep lit; null outside the tour.
  let tourMenu: (TourMenu & { lit: string[] }) | null = null;

  function showTourView(e: CustomEvent<TourView>) {
    const { menu, target } = e.detail;
    tourMenu = menu ? { ...menu, lit: [target ?? []].flat() } : null;
  }

  function startOnboardingIfFirstRun() {
    if (!isSet('onboardingDone')) onboardingOpen = true;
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

  function closeOnboarding() {
    onboardingOpen = false;
    tourMenu = null;
    remember('onboardingDone', true);
  }

  // Web deep link: the current URL, or the one a second window left for this one,
  // /<domain>/<author-pubkey-hex>/<dTag>, e.g. /move/<64 hex>/listing-<uuid>
  // or /mission/<64 hex>/mission-<uuid>. `domain` is a real Cloud Atlas
  // domain (move, goods, food, skills, ...) or the fixed segment `mission`
  // — never "listing" (that's an operating mode, not a domain). The link
  // addresses the replaceable resource (author + d-tag), so it survives
  // edits. There is no fallback: any path that doesn't match this exact
  // shape leaves `deepLink` null. This is the only URL handling in the
  // app — no router.
  let deepLink: DeepLink | null = null;

  // ─── One window runs the app (shared/windowLock.ts) ─────────────────
  //
  // 'other': another window of this browser runs it; this one only says where to go.
  let role: 'checking' | 'main' | 'other' = 'checking';
  let elsewhere = '';

  const OPEN_ELSEWHERE = 'Cloud Atlas OS is already open in another window. Please go back to it.';
  const NO_LINKS_ELSEWHERE = 'Cloud Atlas OS is already open in another window. You can’t open links while live.';
  const LINK_HANDED_OVER = 'The link will open in your other window. You can close this one and go back there.';
  const NO_LINKS = 'You can’t open links while live.';
  const NOT_A_LINK = 'That is not a Cloud Atlas OS link.';
  const APP_ONLY = 'This works only in the Cloud Atlas OS app.';
  const TOAST_MS = 6000;
  // The newest release carries both files under these names.
  const RELEASE = 'https://github.com/worldpeaceenginelabs/CLOUD-ATLAS.OS/releases/latest/download';
  const ANDROID_FILE = `${RELEASE}/CloudAtlasOS.apk`;
  const WINDOWS_FILE = `${RELEASE}/CloudAtlasOS-Setup.exe`;

  /** Live: from searching or offering until the ride is over. */
  const isLive = (status: string | undefined) => status === 'searching' || status === 'confirming' || status === 'matched';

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

  /** A link that waits until it is known whether a ride runs. */
  let pendingLink: DeepLink | null = null;
  /** A link a second window has left, waiting for Yes or No. */
  let offeredLink: DeepLink | null = null;
  /** The text of the "Get the full app" window; null while it is closed. */
  let needApp: string | null = null;
  let toast = '';
  let toastTimer: ReturnType<typeof setTimeout> | undefined;

  function showToast(text: string) {
    clearTimeout(toastTimer);
    toast = text;
    toastTimer = setTimeout(() => (toast = ''), TOAST_MS);
  }

  // The one way a link gets opened.
  // Not while the tour runs: it comes first, the link opens when it is closed.
  $: if (pendingLink && $appStore.liveRestored && !onboardingOpen) {
    if (isLive($appStore.live?.status)) showToast(NO_LINKS);
    else deepLink = { ...pendingLink };
    pendingLink = null;
  }

  function collectHandedLink() {
    const path = takeHandedLink();
    const link = path === null ? null : parseDeepLinkPath(path);
    if (!link) return;
    if (isLive($appStore.live?.status)) showToast(NO_LINKS);
    else offeredLink = link;
  }

  function openOfferedLink() {
    pendingLink = offeredLink;
    offeredLink = null;
  }

  // The question about a link is asked only when the app is open: key question done, splash left, tour closed.
  // Until then the link waits.
  $: appOpen = !firstStart && !showPicture && !onboardingOpen;

  /** A link pasted into the app: the whole https link or the path; only the path counts. */
  function openPastedLink(e: CustomEvent<string>) {
    const link = parseDeepLinkPath(e.detail.trim().replace(/^https?:\/\/[^/]+/i, '').split(/[?#]/)[0]);
    if (!link) {
      showToast(NOT_A_LINK);
      return;
    }
    aboutOpen = false;
    pendingLink = link;
  }

  const shortLink = (link: DeepLink) => `…/${link.domain}/${link.author.slice(0, 4)}…${link.author.slice(-4)}/…`;

  function parseDeepLinkPath(pathname: string): DeepLink | null {
    const parts = pathname.split('/').filter(Boolean);
    if (parts.length !== 3) return null;
    const [domain, author, dTag] = parts;
    if (domain !== 'mission' && !DOMAINS.some((d) => d.id === domain)) return null;
    if (!/^[0-9a-f]{64}$/.test(author)) return null;
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(dTag)) return null;
    return { domain, author, dTag };
  }

  // Owner-initiated deletion (cesium/EntityDetails.svelte's or missions/
  // SwarmGovernance.svelte's Delete button) bubbles up through EntityLayer
  // as a plain `delete` event carrying the full record — exactly like
  // HexMenu's submit events — captured here as reactive state and passed
  // straight down to Orchestrator, never forwarded as a direct call.
  // `kind` picks which of the two (otherwise identical) tombstone flows
  // applies; it's already on the record, no extra lookup needed.
  let deleteRequest: { id: string; kind: 'listing' | 'mission' } | null = null;

  function handleDeleteRequest(e) {
    deleteRequest = { id: e.detail.id, kind: e.detail.kind };
  }

  // A newly created or edited mission (missions/SwarmGovernance.svelte's
  // Submit/Save) reaches here from two different places — HexMenu's own
  // "new mission" modal (missionSubmit) and EntityLayer's "existing
  // mission" card (also missionSubmit, forwarded the same way) — both
  // just set the same reactive state and pass it down, same pattern as
  // everything else in this file.
  let missionSubmit: {
    dTag?: string;
    title: string;
    description: string;
    location: MissionLocation;
    lanes: MissionLanes;
  } | null = null;

  function handleMissionSubmit(e) {
    missionSubmit = e.detail;
  }

  // Orchestrator is mounted persistently (it owns a standing relay
  // connection, the tombstone watcher and any in-progress LIVE session —
  // none of that should restart on every submit). New work reaches it
  // purely as a prop: HexMenu's submit events only bubble to their direct
  // parent (this component), so they're captured here as plain reactive
  // state and passed straight down — no event forwarding, no bind:this,
  // no controller layer.
  let submit: { payload: { tags: string[][]; content: string }; action: "offer" | "search" } | null = null;

  // The menu locks with the tap itself, before anything is awaited; the
  // Orchestrator releases it once the submit is dealt with.
  function lockMenu() {
    appStore.update((s) => ({ ...s, submitting: true }));
  }

  function handleOfferSubmit(e) {
    lockMenu();
    submit = { payload: e.detail, action: "offer" };
  }

  function handleSearchSubmit(e) {
    lockMenu();
    submit = { payload: e.detail, action: "search" };
  }

  function handleHexMenuInteraction() {
    appStore.update((s) => ({ ...s, lastError: null }));
  }

  // A key pasted into the profile panel (cesium/EntityLayer.svelte hosts the
  // panel and re-dispatches its `importKey`). Same pattern as `deleteRequest`:
  // captured here as plain reactive state, passed straight down to
  // Orchestrator, which owns the key store and reports the outcome back
  // through the Store (`reloadRequired` / `keyImportError`).
  let importKeyRequest: { input: string } | null = null;

  function handleImportKey(e) {
    importKeyRequest = { input: e.detail.input };
  }

  let workspaceEl;
  let resizeObserver;
  let landscape = true;

  // Toggle Workspace: switches between the existing 50/50 landscape/
  // portrait split and a 100% globe view. Plain local boolean, no store —
  // the existing landscape/portrait logic above is untouched and simply
  // gets overridden by the .fullscreen class when this is true.
  let fullGlobe = false;

  function toggleWorkspace() {
    fullGlobe = !fullGlobe;
  }

  // MissionTV: App.svelte only knows whether it's open. The component owns
  // its own chrome (.panel + CloseButton) and dispatches `close` — same
  // contract as the mission components HexMenu mounts (Omnipedia etc.).
  let missionTVOpen = false;
  let entityLayer: EntityLayer | undefined;

  // LIVE on the map: HexMenu says what is chosen, liveMap() what is shown, LiveLayer draws it.
  let liveMenu: { active: boolean; route: Parameters<typeof liveMap>[1] } = { active: false, route: null };
  $: liveActive = liveMenu.active || !!$appStore.live;
  $: liveOnMap = liveMap($appStore.live, liveMenu.route, $appStore.liveNow);

  // About: same contract as MissionTV — App.svelte only knows whether it's
  // open; the component owns its chrome and dispatches `close`.
  let aboutOpen = false;

  function updateLayout() {
    if (!workspaceEl) return;
    const ws = workspaceEl.getBoundingClientRect();
    landscape = ws.width >= ws.height;
  }

  function setupWorkspaceObserver() {
    if (!workspaceEl) return;

    resizeObserver = new ResizeObserver(updateLayout);
    resizeObserver.observe(workspaceEl);
    updateLayout();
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
    pendingLink = link;
    window.addEventListener('storage', collectHandedLink);
    document.addEventListener('visibilitychange', collectHandedLink);
  });

  onDestroy(() => {
    window.removeEventListener('storage', collectHandedLink);
    document.removeEventListener('visibilitychange', collectHandedLink);
    clearTimeout(toastTimer);
    if (resizeObserver) resizeObserver.disconnect();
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
  <div class="workspace" class:fullscreen={fullGlobe} bind:this={workspaceEl}>

    <div class="background-layer" class:hidden={fullGlobe}>
      <HexMenu
        tour={tourMenu}
        inBrowser={!shell()}
        on:needApp={(e) => (needApp = e.detail)}
        locked={$appStore.submitting || $appStore.inFlight || !!$appStore.live || !!$appStore.liveStart}
        liveOpen={!!$appStore.live}
        repick={$appStore.repick}
        on:repicked={() => appStore.update((s) => ({ ...s, repick: false }))}
        rideDone={$appStore.live?.endReason === 'self_done' || $appStore.live?.endReason === 'partner_done'}
        on:tooltip={(e) => (tooltip = e.detail)}
        on:offerSubmit={handleOfferSubmit}
        on:searchSubmit={handleSearchSubmit}
        on:interaction={handleHexMenuInteraction}
        on:missionSubmit={handleMissionSubmit}
        on:live={(e) => (liveMenu = e.detail)}
      />
    </div>

    <!-- The globe sits between the hex background and the menu hexagons, and stays where it is in Fullscreen. -->
    <div class="cesium-layer" class:landscape={landscape} class:portrait={!landscape}>
      <Cesium />
    </div>

    <div
      class="globe-window"
      class:landscape={landscape}
      class:portrait={!landscape}
      class:fullscreen={fullGlobe}
    >
      <LiveLayer
        route={liveOnMap.route}
        partner={liveOnMap.partner}
        northUp={liveActive}
        fullscreen={fullGlobe}
      />

      <ProgressBar />
      <EntityLayer
        bind:this={entityLayer}
        {deepLink}
        inBrowser={!shell()}
        on:appOnly={() => showToast(APP_ONLY)}
        on:delete={handleDeleteRequest}
        on:missionSubmit={handleMissionSubmit}
        on:importKey={handleImportKey}
        loadNsec={exportNsec}
      />

      <OverlayLayer {tooltip} />
    </div>

    <Orchestrator
      {submit}
      {deleteRequest}
      {missionSubmit}
      {importKeyRequest}
      openDeepLink={deepLink}
    />

    <!-- Hidden while a window is open on a phone or in portrait — see the rule in <style>. -->
    <button class="corner-btn mission-tv-btn" data-onboarding="missiontv" on:click={() => (missionTVOpen = true)} title="MissionTV">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <rect x="2" y="7" width="20" height="15" rx="2" ry="2"/>
        <polyline points="17 2 12 7 7 2"/>
      </svg>
    </button>

    {#if missionTVOpen}
      <MissionTV on:close={() => (missionTVOpen = false)} />
    {/if}

    <button class="corner-btn about-btn" on:click={() => (aboutOpen = true)} title="About">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <circle cx="12" cy="12" r="10"/>
        <line x1="12" y1="16" x2="12" y2="12"/>
        <line x1="12" y1="8" x2="12.01" y2="8"/>
      </svg>
    </button>

    {#if aboutOpen}
      <About on:close={() => (aboutOpen = false)} on:openLink={openPastedLink} />
    {/if}

    {#if $appStore.liveRestored}
      <button class="corner-btn locate-btn" on:click={() => entityLayer?.locateMe()} title="My location" aria-label="My location">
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

    <button class="corner-btn workspace-toggle" on:click={toggleWorkspace}>
      {fullGlobe ? 'Split View' : 'Fullscreen'}
    </button>

    {#if onboardingOpen}
      <Onboarding on:close={closeOnboarding} on:view={showTourView} />
    {/if}

  </div>
{/if}
</div>

{#if offeredLink && appOpen}
  <div class="link-backdrop">
    <div class="link-dialog glass-window" role="dialog" aria-modal="true" aria-label="Open link">
      <p>Open <b>{shortLink(offeredLink)}</b> here? Unsaved changes will be lost.</p>
      <div class="link-actions">
        <button on:click={() => (offeredLink = null)}>No</button>
        <button class="yes" on:click={openOfferedLink}>Yes</button>
      </div>
    </div>
  </div>
{/if}

{#if needApp}
  <div class="link-backdrop">
    <div class="link-dialog app-dialog glass-window" role="dialog" aria-modal="true" aria-label="Get the full app">
      <ModalHeader title="Get the full app" onClose={() => (needApp = null)} />
      <div class="app-body">
        <p>{needApp}</p>
        <div class="link-actions">
          <a href={ANDROID_FILE}>Android</a>
          <a href={WINDOWS_FILE}>Windows</a>
        </div>
      </div>
    </div>
  </div>
{/if}

{#if toast}
  <button class="toast" aria-live="polite" on:click={() => (toast = '')}>{toast}</button>
{/if}

<!-- DIAG -->
<LiveDiag />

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
       left, Fullscreen/Split View bottom right) from the screen edge. The
       top/bottom edges add their safe-area inset on top of it. */
    --edge-gap: 10px;

    /* z-index of the search result list (ListingResultList). Stacking order
       is HexMenu < result list < EntityDetails. EntityDetails renders inside
       .globe-window, so in split view the list sits just below it (18 < 20). */
    --result-list-z: 18;
  }

  /* Fullscreen: the list must stay on top of the globe, with EntityDetails
     still above the list. EntityDetails lives inside .globe-window, so the
     window must not form its own stacking context here (z-index: auto) —
     its children (details 40/41) then compete directly with the list. The
     Cesium canvas is isolated in .cesium-layer so its internal z-indexes
     cannot leak above the list. */
  .workspace.fullscreen {
    --result-list-z: 25;
  }

  .globe-window.fullscreen {
    z-index: auto;
  }

  .background-layer {
    position: absolute;
    inset: 0;
  }

  .background-layer.hidden {
    visibility: hidden;
    pointer-events: none;
  }

  .background-layer > :global(*) {
    width: 100%;
    height: 100%;
  }

  .globe-window {
    position: absolute;
    z-index: 20;
  }

  .globe-window.landscape {
    top: 0;
    right: 0;
    width: 50%;
    height: 100%;
  }

  .globe-window.portrait {
    left: 0;
    right: 0;
    bottom: 0;
    width: 100%;
    height: 50%;
  }

  .globe-window.fullscreen {
    top: 0;
    right: 0;
    left: 0;
    bottom: 0;
    width: 100%;
    height: 100%;
  }

  /* Same size and place in Split View and Fullscreen. The globe is centered in this box, and the box is a third
     larger than the screen and starts at its edge, so the centre of the globe sits two thirds across (two thirds down
     in portrait). z-index 5: above the hex background (HexGrid 2), below the menu hexagons (.hexmenu 10). Isolated, so
     Cesium's own z-indexes cannot leak out. */
  .cesium-layer {
    position: absolute;
    top: 0;
    left: 0;
    z-index: 5;
    isolation: isolate;
  }

  .cesium-layer.landscape {
    width: 133.3333%;
    height: 100%;
  }

  .cesium-layer.portrait {
    width: 100%;
    height: 133.3333%;
  }

  /* The window only holds the panels now. Its own box must not catch clicks meant for the globe underneath;
     everything inside it still does (the tooltip layer ignores them on its own). */
  .globe-window {
    pointer-events: none;
  }

  .globe-window > :global(*:not(.overlay-layer)) {
    pointer-events: auto;
  }

  /* The second window: nothing but where to go. */
  .link-backdrop {
    position: fixed;
    inset: 0;
    z-index: 1100;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 1em;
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
    flex: 1;
    padding: 0.55em 1em;
    border-radius: 999px;
    background: linear-gradient(90deg, #335bf4, #2ae9c9);
    color: #0b0b0d;
    font-weight: 600;
    text-align: center;
    text-decoration: none;
  }

  /* The header bar sits flush with the edge of the window. */
  .app-dialog {
    padding: 0;
    overflow: hidden;
  }

  .app-body {
    padding: 1.4em;
  }

  .link-actions button.yes {
    border: none;
    background: linear-gradient(90deg, #335bf4, #2ae9c9);
    color: #0b0b0d;
  }

  .toast {
    position: fixed;
    left: 50%;
    bottom: 5.5em;
    transform: translateX(-50%);
    z-index: 1100;
    width: max-content;
    max-width: calc(100vw - 2em);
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

  /* Round-cornered glass buttons (MissionTV, About, Fullscreen/Split View)
     — look only, position comes from the per-button rules below */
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
    z-index: 25; /* behind the LIVE panel (30), above the globe window (20) */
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

  /* My location button (above Fullscreen / Split View) */
  .locate-btn {
    bottom: calc(var(--edge-gap) * 2 + 40px + env(safe-area-inset-bottom, 0px));
    right: var(--edge-gap);
  }

  /* Fullscreen / Split View button (bottom right) — the only one with a
     text label, so it keeps the 40px height but sizes its width to the text */
  .workspace-toggle {
    bottom: calc(var(--edge-gap) + env(safe-area-inset-bottom, 0px));
    right: var(--edge-gap);
    width: auto;
    padding: 0 14px;
    font: inherit;
    font-size: 14px;
    white-space: nowrap;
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
