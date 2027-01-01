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
  // It mediates nothing: no entry has props or events. The windows of the
  // menu (Location, Mission 1, Mission 2, Omnipedia, the Operator Agreement)
  // are shown for `menuWindow`, one at a time; Details and Anypay stay in
  // the HexMenu.
  // -----------------------------------------------------------------------
  import { appStore, selectedRecord } from './orchestrator/appStore';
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
  import Mission1 from './missions/Mission1.svelte';
  import SwarmGovernance from './missions/SwarmGovernance.svelte';
  import Omnipedia from './missions/Omnipedia.svelte';
  import OperatorAgreement from './hexmenu/OperatorAgreement.svelte';
  import Notices from './Notices.svelte';
  import LiveDiag from './live/LiveDiag.svelte'; // DIAG
</script>

<ProgressBar />
<LiveLayer />
<EntityLayer />
<CornerButtons />

{#if $appStore.listingView && $appStore.menuOnMap.listings}<ListingResultList />{/if}
{#if $appStore.profileOpen}<ProfilePanel />{/if}
{#if $selectedRecord}<EntityDetails />{/if}
{#if $appStore.live || $appStore.liveStart}<LiveOverlay />{/if}
{#if $appStore.missionTVOpen}<MissionTV />{/if}
{#if $appStore.aboutOpen}<About />{/if}

{#if $appStore.menuWindow === 'mission1'}<Mission1 />{/if}
{#if $appStore.menuWindow === 'mission2'}<SwarmGovernance />{/if}
{#if $appStore.menuWindow === 'omnipedia'}<Omnipedia />{/if}
{#if $appStore.menuWindow === 'operatorAgreement'}<OperatorAgreement />{/if}
{#if $appStore.locationPick}<Location />{/if}

{#if $appStore.marketing}<Marketing />{/if}
{#if $appStore.timeModal}<TimeModal />{/if}

{#if $appStore.tour}<Onboarding />{/if}

<Notices />
<LiveDiag />
