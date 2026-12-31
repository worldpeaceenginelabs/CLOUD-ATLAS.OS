<script lang="ts">
  // missions/SwarmGovernance.svelte
  // -----------------------------------------------------------------------
  // Mission 2 in the HexMenu creation flow — new-mission form only. Shown by
  // OverlayLayer.svelte while the menu's window is 'mission2'.
  //
  // Viewing/editing an *existing* mission is EntityDetails.svelte's job
  // (see cesium/EntityDetails.svelte's Mission Edit section). This
  // component renders its own chrome (`.modal-panel`, own ModalHeader) and
  // talks to the Store only: the mission goes out with requestMission, the
  // form stays open and locked until the Store says what became of it
  // (`missionSave`), and closes itself once it is published
  // (closeMenuWindow). While anything is filled in it says so
  // (setMenuWindowDirty), so that another window does not replace it without
  // asking.
  //
  // Still primarily UI: it renders the form and delegates the actual
  // Point/Area picking *session* entirely to hexmenu/Location.svelte, asked
  // for through the Store (pickLocation), shown by OverlayLayer.svelte; its
  // answer comes back the same way. It still calls cesium/api.ts directly
  // for one thing Location.svelte deliberately leaves to its caller:
  // clearing the *confirmed* marker/rectangle once this form's workflow
  // ends (submit, or the form closing unsubmitted) — see Location.svelte's
  // own onDestroy comment for why that's the caller's job, not the
  // picker's. Builds the mission payload — no direct Nostr communication
  // here: the publish stays entirely in the Orchestrator's flow.
  // -----------------------------------------------------------------------

  import { onDestroy, onMount } from 'svelte';
  import { pick } from '../cesium/api';
  import type { LocationResult } from '../hexmenu/Location';
  import MissionForm, { type LaneId } from './MissionForm.svelte';
  import ModalHeader from '../shared/ModalHeader.svelte';
  import { MISSION2_STEPS } from '../onboarding/missionSteps';
  import {
    appStore, pickLocation, cancelLocationPick, takeLocationAnswer, openTour, closeTour, requestMission,
    closeMenuWindow, setMenuWindowDirty,
    type MissionLocation,
  } from '../orchestrator/appStore';
  import { isSet } from '../orchestrator/deviceStore';
  import { missingMissionFields } from '../orchestrator/SharedValidationRules';

  let title = '';
  let description = '';
  let links: Record<LaneId, string> = {
    brainstorming: '',
    meetanddo: '',
    petition: '',
    crowdfunding: '',
  };
  let pickedLocation: MissionLocation | null = null;

  /** Anything filled in is lost if the window is replaced. */
  $: setMenuWindowDirty(
    'mission2',
    title.trim() !== '' || description.trim() !== '' || Object.values(links).some((link) => link.trim() !== '') || pickedLocation !== null,
  );

  $: formValid = missingMissionFields({ title, description, lanes: links, location: pickedLocation }).length === 0;

  /** The number of the submit this form is waiting for. */
  let sent: number | null = null;
  $: save = sent !== null && $appStore.missionSave?.nonce === sent ? $appStore.missionSave.status : null;
  $: saving = save === 'saving';
  $: if (save === 'saved') closeMenuWindow();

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
    if (!formValid || !pickedLocation || saving) return;

    sent = requestMission({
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

  /** The location dialog is open for this form. */
  $: locationPickerOpen = $appStore.locationPick?.asker === 'mission';

  function openPicker(mode: 'point' | 'area') {
    pickLocation({ asker: 'mission', geometry: mode });
  }

  // The dialog's answer, once it has been given (a cancel hands over nothing).
  $: if ($appStore.locationAnswer?.asker === 'mission') applyLocation(takeLocationAnswer('mission'));

  function applyLocation(d: LocationResult | null) {
    if (d?.geometry === 'point') {
      pickedLocation = { kind: 'point', latitude: d.point.latitude, longitude: d.point.longitude };
    } else if (d?.geometry === 'area') {
      pickedLocation = { kind: 'area', ...d.area };
    }
  }

  // "Change" only drops the choice and its marker: Pick Point and Pick Area
  // are offered again, no picker opens by itself.
  function changeLocation() {
    pickedLocation = null;
    clearPickerPreview();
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
  onDestroy(() => {
    clearPickerPreview();
    // An open dialog or tour goes with the form.
    cancelLocationPick('mission');
    closeTour(MISSION2_STEPS);
  });

  // ─── First-time spotlight tour ───
  // Shown the first time this form is opened on this device, remembered as a
  // flag (deviceStore.ts). Copy in
  // onboarding/missionSteps.ts; the targets are the `data-onboarding`
  // attributes below. The short delay lets the person see the form before
  // the screen dims.
  const TOUR_DELAY_MS = 350;

  onMount(() => {
    const id = setTimeout(() => {
      if (!isSet('tourMission2')) openTour({ steps: MISSION2_STEPS, align: 'left', flag: 'tourMission2' });
    }, TOUR_DELAY_MS);
    return () => clearTimeout(id);
  });
</script>

<div class="modal-panel half" class:picker-open={locationPickerOpen}>
  <ModalHeader title="Swarm Governance" onClose={closeMenuWindow} />

  <MissionForm
    bind:title
    bind:description
    bind:links
    location={pickedLocation}
    pickerOpen={locationPickerOpen}
    submitLabel={saving ? 'Saving…' : 'Submit'}
    submitDisabled={!formValid}
    locked={saving}
    on:submit={handleSubmit}
    on:pick={(e) => openPicker(e.detail)}
    on:change={changeLocation}
  />
</div>

<style>
  .modal-panel {
    color: #eee;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
  }

  /*
   * Hidden (not unmounted) while Location.svelte is open — visibility,
   * not display:none, so form state (title/description/links/
   * pickedLocation, all plain component state, not DOM state) survives
   * regardless either way. Location.svelte is a sibling of this window
   * (both are shown by OverlayLayer.svelte), so this never hides it too.
   */
  .modal-panel.picker-open {
    visibility: hidden;
  }
</style>
