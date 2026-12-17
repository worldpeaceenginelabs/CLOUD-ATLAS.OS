<script lang="ts">
  // missions/SwarmGovernance.svelte
  // -----------------------------------------------------------------------
  // Mission 2 in the HexMenu creation flow — new-mission form only.
  //
  // Viewing/editing an *existing* mission is EntityDetails.svelte's job
  // now (see cesium/EntityDetails.svelte's Mission Edit section) — this
  // component no longer has a `record` prop, no read-only/owner mode, no
  // Marketing/Delete. It renders its own chrome (`.modal-panel`, own
  // ModalHeader) — same pattern EntityDetails.svelte uses for itself,
  // and Mission1.svelte/Omnipedia.svelte each do independently too.
  // HexMenu just decides *whether* to mount it (missionModal===2) and
  // reacts to its `submit`/`close` events; it owns none of this
  // component's chrome or CSS.
  //
  // Still primarily UI: it renders the form and delegates the actual
  // Point/Area picking *session* entirely to hexmenu/Location.svelte
  // (never talks to pickLocation.ts/pickArea.ts/route.ts directly, and
  // never runs its own enable/disable state machine — Location.svelte
  // is now the single place that owns that, plus the zoom-required
  // gate, same component the HexMenu location flow and
  // EntityDetails.svelte's Mission edit form both use). It still calls
  // cesium/api.ts directly for one thing Location.svelte deliberately
  // leaves to its caller: clearing the *confirmed* marker/rectangle
  // once this form's workflow ends (submit, or the form closing
  // unsubmitted) — see Location.svelte's own onDestroy comment for why
  // that's the caller's job, not the picker's. Builds the mission
  // payload and dispatches `submit` — no direct Nostr communication
  // here. The actual publish stays entirely in Orchestrator's existing
  // flow (App.svelte -> missionSubmit prop).
  // -----------------------------------------------------------------------

  import { createEventDispatcher, onDestroy, onMount } from 'svelte';
  import { pick } from '../cesium/api';
  import Location from '../hexmenu/Location.svelte';
  import MissionForm, { type LaneId } from './MissionForm.svelte';
  import ModalHeader from '../shared/ModalHeader.svelte';
  import Onboarding from '../onboarding/Onboarding.svelte';
  import { MISSION2_STEPS } from '../onboarding/missionSteps';
  import type { MissionLocation } from '../orchestrator/appStore';

  const dispatch = createEventDispatcher();

  /** A workflow is running: the Orchestrator's own state, passed down. */
  export let busy = false;
  /** What the Orchestrator has to say, passed down. */
  export let error: string | null = null;

  /** One for this form, so that a second try replaces the first and does not add a mission. */
  const dTag = `mission-${crypto.randomUUID()}`;
  /** Submit was tapped: from here on the outcome is shown in the form. */
  let sent = false;
  let sawBusy = false;

  // The form stays open until the mission is published.
  $: if (sent) {
    if (busy) sawBusy = true;
    else if (sawBusy) {
      sawBusy = false;
      if (!error) dispatch('close');
    }
  }

  let title = '';
  let description = '';
  let links: Record<LaneId, string> = {
    brainstorming: '',
    meetanddo: '',
    petition: '',
    crowdfunding: '',
  };
  let pickedLocation: MissionLocation | null = null;

  $: formValid =
    title.trim().length > 0 &&
    description.trim().length > 0 &&
    links.brainstorming.trim().length > 0 &&
    pickedLocation !== null;

  // Not part of the picking session (that's entirely Location.svelte's
  // job now) — this only wipes a *confirmed* marker/rectangle left on
  // the globe once this component's own workflow ends, either by a
  // successful submit or by the whole form being closed/destroyed
  // without submitting. Safe to call even if nothing was ever picked or
  // confirmed (pick.clear()/pick.area.clear() are no-ops in that case).
  function clearPickerPreview(): void {
    pick.clear();
    pick.area.clear();
  }

  function handleSubmit() {
    if (busy || !formValid || !pickedLocation) return;

    sent = true;

    dispatch('submit', {
      dTag,
      title: title.trim(),
      description: description.trim(),
      location: pickedLocation,
      lanes: {
        brainstorming: links.brainstorming.trim(),
        meetanddo: links.meetanddo.trim(),
        petition: links.petition.trim(),
        crowdfunding: links.crowdfunding.trim(),
      },
    });
  }

  // ─── Location picking (Point or Area — never Route, per the mission spec) ──
  // The picking *session* itself is delegated entirely to Location.svelte,
  // mounted below only while locationPickerOpen is true — no pickingMode,
  // no enable/disable state machine here anymore (see clearPickerPreview()
  // above for the one direct pick.* use that remains: end-of-workflow
  // cleanup, not picking).

  let locationPickerOpen = false;
  let pickerGeometry: 'point' | 'area' = 'point';

  function openPicker(mode: 'point' | 'area') {
    pickerGeometry = mode;
    locationPickerOpen = true;
  }

  function onLocationConfirm(e) {
    const d = e.detail;
    if (d.geometry === 'point') {
      pickedLocation = { kind: 'point', latitude: d.point.latitude, longitude: d.point.longitude };
    } else if (d.geometry === 'area') {
      pickedLocation = { kind: 'area', ...d.area };
    }
    locationPickerOpen = false;
  }

  function onLocationCancel() {
    locationPickerOpen = false;
  }

  // "Change" only drops the choice and its marker: Pick Point and Pick Area
  // are offered again, no picker opens by itself.
  function changeLocation() {
    pickedLocation = null;
    clearPickerPreview();
  }

  // Own ModalHeader now (previously HexMenu's, on .mission-modal-content)
  // — just needs to signal the parent to unmount this component.
  // onDestroy below already handles the actual cleanup that follows.
  function close() {
    dispatch('close');
  }

  // Covers this component being closed/destroyed *without* submitting
  // (via the ModalHeader above, or however the parent ends up unmounting
  // it) while a location was already confirmed — handleSubmit's
  // clearPickerPreview() only runs on the submit path, so this is the
  // other place a confirmed marker/rectangle needs to be wiped. If
  // Location.svelte itself is still mounted (locationPickerOpen) when
  // this fires, Svelte destroys it first, which already disables/clears
  // its own in-progress preview — this call only concerns the separate,
  // already-confirmed marker.
  onDestroy(clearPickerPreview);

  // ─── First-time spotlight tour ───
  // Shown the first time this form is opened on this device, remembered in
  // localStorage — same pattern as HexMenu's OPERATOR_ACCEPT_KEY. Copy in
  // onboarding/missionSteps.ts; the targets are the `data-onboarding`
  // attributes below. The short delay lets the person see the form before
  // the screen dims.
  const TOUR_KEY = 'cloud-atlas-onboarding-mission2';
  const TOUR_DELAY_MS = 350;
  let tourOpen = false;

  onMount(() => {
    const id = setTimeout(() => {
      let seen = false;
      try { seen = localStorage.getItem(TOUR_KEY) === 'true'; } catch {}
      if (!seen) tourOpen = true;
    }, TOUR_DELAY_MS);
    return () => clearTimeout(id);
  });

  function onTourClose(e: CustomEvent<{ completed: boolean }>) {
    // completed=false: no target was found, nothing was shown — try again next time.
    if (e.detail.completed) {
      try { localStorage.setItem(TOUR_KEY, 'true'); } catch {}
    }
    tourOpen = false;
  }
</script>

<div class="modal-panel" class:picker-open={locationPickerOpen}>
  <ModalHeader title="Swarm Governance" onClose={close} />

  <MissionForm
    bind:title
    bind:description
    bind:links
    location={pickedLocation}
    pickerOpen={locationPickerOpen}
    submitLabel="Submit"
    submitDisabled={!formValid || busy}
    status={sent && busy ? 'Synchronizing…' : null}
    error={sent && !busy ? error : null}
    on:submit={handleSubmit}
    on:pick={(e) => openPicker(e.detail)}
    on:change={changeLocation}
  />

  {#if locationPickerOpen}
    <Location
      geometry={pickerGeometry}
      on:confirm={onLocationConfirm}
      on:cancel={onLocationCancel}
    />
  {/if}
</div>

{#if tourOpen}
  <Onboarding steps={MISSION2_STEPS} align="left" on:close={onTourClose} />
{/if}

<style>
  .modal-panel {
    color: #eee;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
  }

  /*
   * Hidden (not unmounted) while Location.svelte is open — visibility,
   * not display:none, so form state (title/description/links/
   * pickedLocation, all plain component state, not DOM state) survives
   * regardless either way. Location.svelte's own DOM lives in
   * document.body via its portal action, so this never hides it too.
   */
  .modal-panel.picker-open {
    visibility: hidden;
  }
</style>
