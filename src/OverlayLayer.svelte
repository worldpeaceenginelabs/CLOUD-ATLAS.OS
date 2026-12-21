<script lang="ts">
  // OverlayLayer.svelte
  // -----------------------------------------------------------------------
  // Everything on screen except the HexMenu, the globe (Cesium) and the
  // Orchestrator. One list: a component and, if it is not always there, the
  // condition under which the Store says it is. The components are dumb —
  // they read the Store and ask it for what the person taps (the named
  // functions of orchestrator/appStore.ts) — so it does not matter where in
  // this list a component stands; the z-index of each decides what covers
  // what. The ones with a plain `{#if}` are windows; the ones without are
  // always there (the two that sync the globe, the loading bar, the buttons,
  // the notices).
  //
  // Onboarding, Marketing and Location are widgets that are driven by props
  // and events; the entries below hand them what the Store holds and write
  // their answer back.
  // -----------------------------------------------------------------------
  import { appStore, selectedRecord, closeMarketing, answerLocation, setTourMenu } from './orchestrator/appStore';
  import { finishAppTour, finishTour } from './orchestrator/deviceStore';
  import ProgressBar from './shared/ProgressBar.svelte';
  import LiveLayer from './cesium/LiveLayer.svelte';
  import EntityLayer from './cesium/EntityLayer.svelte';
  import CornerButtons from './CornerButtons.svelte';
  import ListingResultList from './listing/ListingResultList.svelte';
  import ProfilePanel from './profile/ProfilePanel.svelte';
  import EntityDetails from './cesium/EntityDetails.svelte';
  import LiveOverlay from './live/LiveOverlay.svelte';
  import MissionTV from './missions/MissionTV.svelte';
  import About from './shared/About.svelte';
  import Marketing from './shared/Marketing.svelte';
  import TimeModal from './shared/TimeModal.svelte';
  import Location from './hexmenu/Location.svelte';
  import Onboarding from './onboarding/Onboarding.svelte';
  import Notices from './Notices.svelte';
  import LiveDiag from './live/LiveDiag.svelte'; // DIAG
</script>

<ProgressBar />
<LiveLayer />
<EntityLayer />
<CornerButtons />

{#if $appStore.listingView}<ListingResultList />{/if}
{#if $appStore.profileOpen}<ProfilePanel />{/if}
{#if $selectedRecord}<EntityDetails />{/if}
{#if $appStore.live || $appStore.liveStart}<LiveOverlay />{/if}
{#if $appStore.missionTVOpen}<MissionTV />{/if}
{#if $appStore.aboutOpen}<About />{/if}

{#if $appStore.marketing}
  <Marketing
    domain={$appStore.marketing.domain}
    author={$appStore.marketing.author}
    dTag={$appStore.marketing.dTag}
    title={$appStore.marketing.title}
    on:close={closeMarketing}
  />
{/if}

{#if $appStore.timeModal}<TimeModal />{/if}

{#if $appStore.locationPick}
  <Location
    geometry={$appStore.locationPick.geometry}
    on:confirm={(e) => answerLocation(e.detail)}
    on:cancel={() => answerLocation(null)}
  />
{/if}

{#if $appStore.tour}
  <Onboarding
    steps={$appStore.tour.steps}
    align={$appStore.tour.align}
    on:close={(e) => finishTour(e.detail.completed)}
  />
{/if}

{#if $appStore.appTour}
  <Onboarding on:view={(e) => setTourMenu(e.detail)} on:close={finishAppTour} />
{/if}

<Notices />
<LiveDiag />
