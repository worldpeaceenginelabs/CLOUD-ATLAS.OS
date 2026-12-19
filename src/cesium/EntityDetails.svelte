<script lang="ts">
  // EntityDetails.svelte
  // -----------------------------------------------------------------------
  // The single, universal "show what I clicked on" panel for every entity
  // type (Listing, Mission) selected from the Cesium globe. Owns its
  // own chrome (backdrop, panel, position, header) entirely — it is
  // the only place a globe-selected entity gets shown, so there's no
  // sibling component competing for the same job (see
  // missions/SwarmGovernance.svelte's header comment: that component is
  // creation-only now, Mission 2 in the HexMenu flow, and never renders
  // an existing record).
  //
  // Still a "dumb" display component (see orchestrator-prompt.md's UI
  // boundary: "All UI components are intentionally dumb"). It takes a
  // record — whatever Orchestrator.svelte looked up in the Store for the
  // entity the person just clicked on the Cesium globe — and renders it.
  // No Nostr, no discovery, no store access, no business logic beyond
  // picking apart which plain fields a given record kind has.
  //
  // Owner-only actions (Edit, Delete): still no direct Nostr
  // communication here. Edit toggles this same panel into an editable
  // form (Mission only, for now — Listing never had an edit
  // capability to begin with, so there's nothing to move over for them);
  // Save dispatches `submit` upward, Delete dispatches `delete` upward.
  // The actual publish/tombstone stays entirely in Orchestrator's
  // existing flow (see EntityLayer.svelte, which forwards both events,
  // and App.svelte, which turns them into Orchestrator's
  // `missionSubmit`/`deleteRequest` props).
  //
  // Marketing is shown to everyone on Listing/Mission records: the owner
  // sees it as "Marketing" next to Edit/Delete, everyone else sees the
  // same button labelled "Share". It is pure UI composition (a link
  // built from two plain fields already on the record), so it opens
  // locally with no event needed.
  //
  // First-time hints: the first time this device opens a post of its own,
  // a one-step spotlight tour explains the Marketing button; the first
  // time it opens someone else's post, one explains Share (see
  // onboarding/entitySteps.ts for the copy). Each is remembered in
  // localStorage — same pattern as HexMenu's OPERATOR_ACCEPT_KEY.
  //
  // Locking: while a workflow runs (`busy`) or this panel's own Save is
  // still waiting for its outcome (`saving`), every owner action — Edit,
  // Marketing, Delete and the whole edit form — is disabled. Close stays
  // available: it changes nothing and must never trap the person during a
  // long relay round trip.
  //
  // Location picking during Mission edit is delegated entirely to
  // hexmenu/Location.svelte (never getActiveViewer(), pickLocation.ts,
  // pickArea.ts, or route.ts directly, and never its own enable/disable
  // state machine) — same component SwarmGovernance's create form and
  // the HexMenu location flow all use. This panel still calls
  // cesium/api.ts directly for one thing Location.svelte deliberately
  // leaves to its caller: clearing a *confirmed* marker/rectangle at
  // this panel's own workflow-transition points (Change, Cancel,
  // Submit, Close) — see clearPickerPreview() below. While editing a
  // Mission, the backdrop is deliberately not rendered (see the
  // template below), so a click on the globe to pick a new Point/Area
  // reaches Cesium instead of just closing this panel.
  // -----------------------------------------------------------------------
  import { createEventDispatcher, onMount, onDestroy } from 'svelte';
  import type { ListingRecord, MissionRecord, MissionLocation } from '../orchestrator/appStore';
  import { pick } from './api';
  import Location from '../hexmenu/Location.svelte';
  import LocationSelected from '../hexmenu/LocationSelected.svelte';
  import { selectedCard } from '../hexmenu/Location';
  import MissionForm, { LANES, type LaneId } from '../missions/MissionForm.svelte';
  import Marketing from '../shared/Marketing.svelte';
  import ModalHeader from '../shared/ModalHeader.svelte';
  import { formatExpiry } from '../shared/formatExpiry';
  import TimeModal from '../shared/TimeModal.svelte';
  import { getNow } from '../orchestrator/TimeSync';
  import { describeLocalTime } from '../orchestrator/SharedValidationRules';
  import { INTERACTION_MODE_LABELS, type InteractionMode } from '../hexmenu/domains';
  import Onboarding from '../onboarding/Onboarding.svelte';
  import { ENTITY_OWNER_STEPS, ENTITY_VISITOR_STEPS } from '../onboarding/entitySteps';
  import type { OnboardingStep } from '../onboarding/steps';

  $: interactionModeLabel = record?.kind === 'listing'
    ? INTERACTION_MODE_LABELS[record.content.interactionMode as InteractionMode]
    : '';

  export let record: ListingRecord | MissionRecord | null = null;

  // Snapshot of the validated time, taken when a record is opened; it stays until the details are closed or another record is opened.
  let now: number | null = null;
  let snapshotOf: ListingRecord | MissionRecord | null = null;

  $: if (record !== snapshotOf) {
    snapshotOf = record;
    now = null;
    if (record) void getNow().then((secs) => (now = secs));
  }

  /** The event time whose three-way view is open (a local time with offset), or null. */
  let timeModalValue: string | null = null;
  /** This client's own pubkey (from `$appStore.ownPubkey`) — compared against a listing's/mission's `author` to decide whether to show the owner-only actions below. */
  export let ownPubkey: string | null = null;
  /**
   * A workflow is currently running (`$appStore.inFlight`, passed down by
   * EntityLayer exactly like `ownPubkey` — this component still never
   * touches the store itself). Orchestrator refuses a second workflow anyway,
   * but refuses it *silently*; this is what keeps the person from getting
   * that far: every owner action below is disabled while it's true.
   */
  export let busy = false;
  /** The page runs in a browser, not in an app: Edit and Delete only say that they need the app (`appOnly`). */
  export let inBrowser = false;

  const dispatch = createEventDispatcher();

  $: isOwner = !!record && !!ownPubkey && record.author === ownPubkey;
  /** One name for the button and the window it opens. */
  $: marketingLabel = isOwner ? 'Marketing' : 'Share';

  let showMarketing = false;

  // On touch devices, the tap that picks a Cesium entity (opening this
  // panel) can be followed a moment later by the browser's own
  // synthesized "click" event for that same tap — landing on the
  // backdrop, which now sits exactly where the tap happened, and
  // immediately closing the panel again (visible as a brief flash).
  // Desktop doesn't have this: there Cesium's pick is driven directly by
  // the actual mouse click, so there's no second, delayed click to land
  // on the backdrop. EntityLayer.svelte remounts this component fresh
  // for each newly selected record (`{#if selectedRecord}`), so onMount
  // firing per-selection — not just once for the whole app — is exactly
  // what's needed here.
  let canCloseOnBackdrop = false;
  onMount(() => {
    const id = setTimeout(() => {
      canCloseOnBackdrop = true;
    }, 50);
    // Wait for the panel's 0.18s slide-in to finish before dimming the
    // screen: the spotlight is measured once, and mid-animation the button
    // is still 12px off. It also lets the person see the panel first.
    const tourId = setTimeout(startOnboardingIfFirstTime, ONBOARDING_DELAY_MS);
    return () => {
      clearTimeout(id);
      clearTimeout(tourId);
    };
  });

  // ─── First-time spotlight tour (Marketing / Share) ──────────────────────
  const ONBOARDING_DELAY_MS = 350;
  const OWNER_TOUR_KEY = 'cloud-atlas-onboarding-entity-owner';
  const VISITOR_TOUR_KEY = 'cloud-atlas-onboarding-entity-visitor';

  let tourSteps: OnboardingStep[] | null = null;
  let tourKey = '';

  function startOnboardingIfFirstTime() {
    // `ownPubkey` still null = we can't tell whose post this is yet; showing
    // the wrong button's tour (and marking it seen) would be worse than
    // waiting for the next open. `locked` = the Marketing button is
    // disabled right now, don't spotlight a greyed-out button.
    if (!record || !ownPubkey || locked || editing || showMarketing) return;
    const key = isOwner ? OWNER_TOUR_KEY : VISITOR_TOUR_KEY;
    let seen = false;
    try { seen = localStorage.getItem(key) === 'true'; } catch {}
    if (seen) return;
    tourKey = key;
    tourSteps = isOwner ? ENTITY_OWNER_STEPS : ENTITY_VISITOR_STEPS;
  }

  function onTourClose(e: CustomEvent<{ completed: boolean }>) {
    // completed=false: the button wasn't found (nothing was shown) — try
    // again on the next open instead of burning the hint.
    if (e.detail.completed) {
      try { localStorage.setItem(tourKey, 'true'); } catch {}
    }
    tourSteps = null;
  }

  // ─── Mission edit form — the only record kind with an edit capability ───

  let editing = false;
  let title = '';
  let description = '';
  let links: Record<LaneId, string> = {
    brainstorming: '',
    meetanddo: '',
    petition: '',
    crowdfunding: '',
  };
  let pickedLocation: MissionLocation | null = null;
  // A listing stores a point without a kind, and may have none; a mission's location carries its kind.
  $: shownCard = !record?.location
    ? null
    : selectedCard(record.kind === 'mission' ? record.location : { kind: 'point', ...record.location });
  let locationPickerOpen = false;
  let pickerGeometry: 'point' | 'area' = 'point';

  function loadFormFrom(r: MissionRecord) {
    title = r.content.title;
    description = r.content.description;
    links = { ...r.content.lanes };
    pickedLocation = r.location;
  }

  // Re-hydrate the edit form only when the selected mission actually
  // changes (a different one, or Mission <-> non-Mission) — not on every
  // reference change of the same one, so an in-progress edit never gets
  // clobbered by e.g. a background store refresh of the same mission.
  // (startEdit() reloads it from the then-current record, so the form can
  // never start from an older copy either.)
  let hydratedId: string | null = null;
  $: if (record?.kind === 'mission' && record.id !== hydratedId) {
    loadFormFrom(record);
    editing = false;
    locationPickerOpen = false;
    hydratedId = record.id;
  } else if (record?.kind !== 'mission' && hydratedId !== null) {
    editing = false;
    locationPickerOpen = false;
    hydratedId = null;
  }

  // ─── Save / lock state ──────────────────────────────────────────────────
  //
  // Save no longer leaves edit mode on the spot (that showed the *old*
  // record until the publish had round-tripped through the relays, and lost
  // the input if it failed). It stays in the — now locked — form until the
  // outcome is known:
  //   • the record's eventId changed → the new version came back through the
  //     Store, `record` already carries it → leave edit mode;
  //   • the workflow ended without a new version (failed / aborted) → unlock
  //     and stay in the form with the input intact (the reason shows in
  //     Orchestrator's own status pill).
  let saving = false;
  let saveBaseEventId: string | null = null;
  let sawBusy = false;
  let saveGraceTimer: ReturnType<typeof setTimeout> | undefined;

  /** If no workflow ever starts (e.g. Orchestrator refused up front), don't stay locked forever. */
  const SAVE_START_GRACE_MS = 2000;

  $: locked = busy || saving;

  $: if (saving) {
    if (busy) sawBusy = true;

    if (record && record.eventId !== saveBaseEventId) {
      finishSave(true);
    } else if (sawBusy && !busy) {
      finishSave(false);
    }
  }

  function finishSave(success: boolean) {
    clearTimeout(saveGraceTimer);
    saving = false;
    sawBusy = false;
    if (success) editing = false;
  }

  onDestroy(() => clearTimeout(saveGraceTimer));

  $: formValid =
    title.trim().length > 0 &&
    description.trim().length > 0 &&
    links.brainstorming.trim().length > 0 &&
    pickedLocation !== null;

  // Not part of the picking session (that's entirely Location.svelte's
  // job now, delegated the same way SwarmGovernance.svelte does) — this
  // only wipes a *confirmed* marker/rectangle left on the globe once one
  // of this panel's own workflow transitions happens (Change, Cancel,
  // Submit, or the whole panel closing). Safe to call even if nothing
  // was ever picked or confirmed (pick.clear()/pick.area.clear() are
  // no-ops in that case).
  function clearPickerPreview(): void {
    pick.clear();
    pick.area.clear();
  }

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

  function startEdit() {
    if (inBrowser) return void dispatch('appOnly');
    if (locked || !record || record.kind !== 'mission') return;
    loadFormFrom(record);
    editing = true;
  }

  function cancelEdit() {
    if (locked || !record || record.kind !== 'mission') return;
    clearPickerPreview();
    locationPickerOpen = false;
    loadFormFrom(record);
    editing = false;
  }

  function handleMissionSubmit() {
    if (locked || !record || record.kind !== 'mission' || !formValid || !pickedLocation) return;

    clearPickerPreview();

    saveBaseEventId = record.eventId;
    sawBusy = false;
    saving = true;

    clearTimeout(saveGraceTimer);
    saveGraceTimer = setTimeout(() => {
      if (saving && !sawBusy) finishSave(false);
    }, SAVE_START_GRACE_MS);

    dispatch('submit', {
      dTag: record.dTag,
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
    // Deliberately no `editing = false` here — see "Save / lock state" above.
  }

  // ─── Shared actions ─────────────────────────────────────────────────────

  function close() {
    clearPickerPreview();
    locationPickerOpen = false;
    dispatch('close');
  }

  function requestDelete() {
    if (inBrowser) return void dispatch('appOnly');
    if (locked || !record) return;
    dispatch('delete', record);
    close(); // optimistic — the record disappears from the map once the tombstone round-trips; no reason to keep showing it now
  }

  function onKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape') close();
  }

  // ─── Pure formatting helpers — presentation only, no interpretation ───

  /** `some_id` / `some-id` -> `some id`. IDs in this app use either separator depending on where they come from. */
  function humanize(s: string): string {
    return s.replace(/[_-]/g, ' ');
  }

  function titleOf(r: ListingRecord | MissionRecord): string {
    if (r.kind === 'mission') return r.content.title || 'Mission';
    const content = r.content as Record<string, unknown>;
    if (typeof content?.title === 'string' && content.title) return content.title;
    return humanize(r.model);
  }

  function categoryOf(r: ListingRecord | MissionRecord): string | null {
    if (r.kind === 'mission') return null;
    const content = r.content as Record<string, unknown>;
    if (typeof content?.categoryId === 'string') return humanize(content.categoryId);
    if (Array.isArray(content?.categoryIds) && content.categoryIds.length) {
      return (content.categoryIds as string[]).map(humanize).join(', ');
    }
    return null;
  }

  function fieldOf(r: ListingRecord | MissionRecord, key: string): string | null {
    const content = r.content as Record<string, unknown>;
    const value = content?.[key];
    return typeof value === 'string' && value ? value : null;
  }

</script>

<svelte:window on:keydown={onKeydown} />

{#if record}
  {#if !(record.kind === 'mission' && editing)}
    <div class="backdrop" on:click={() => canCloseOnBackdrop && close()} />
  {/if}

  <div class="modal-panel" class:editing={record.kind === 'mission' && editing} class:picker-open={locationPickerOpen} role="dialog" aria-modal="true">
    <ModalHeader title={record.kind === 'mission' ? 'Mission' : 'Listing'} onClose={close} />

    {#if record.kind === 'mission' && editing}
      <!-- ─── Mission edit form ─────────────────────────────────────── -->
      <MissionForm
        bind:title
        bind:description
        bind:links
        location={pickedLocation}
        pickerOpen={locationPickerOpen}
        submitLabel={saving ? 'Saving…' : 'Save'}
        submitDisabled={!formValid}
        cancelable
        {locked}
        on:submit={handleMissionSubmit}
        on:cancel={cancelEdit}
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
    {:else}
      <div class="scroll">
        <!-- ─── Read-only record view ─────────────────────────────────── -->
        <h2 class="title">{titleOf(record)}</h2>

        {#if record.kind !== 'mission'}
          <div class="model">{record.model.replace(/_/g, ' ')}</div>
        {/if}

        {#if fieldOf(record, 'description')}
          <p class="description">{fieldOf(record, 'description')}</p>
        {/if}

        {#if record.kind === 'listing'}
          <div class="group">
            {#if describeLocalTime(record.content?.date)}
              {@const when = describeLocalTime(record.content.date)}
              <div class="field">
                <span class="label">Date</span>
                <button class="value time-button" type="button" on:click={() => (timeModalValue = String(record.content.date))}>
                  {when.date} {when.time} ({when.utc})
                </button>
              </div>
            {/if}

            {#if categoryOf(record)}
              <div class="field">
                <span class="label">Category</span>
                <span class="value category">{categoryOf(record)}</span>
              </div>
            {/if}

            {#if fieldOf(record, 'contact')}
              <div class="field">
                <span class="label">Contact</span>
                <span class="value">{fieldOf(record, 'contact')}</span>
              </div>
            {/if}

            <div class="field">
              <span class="label">Participation</span>
              <span class="value">{interactionModeLabel}</span>
            </div>
          </div>
        {/if}

        {#if $shownCard}
          <div class="place">
            <LocationSelected cards={[$shownCard]} />
          </div>
        {/if}

        {#if record.kind === 'mission'}
          <div class="mf-lanes-display">
            {#each LANES as lane}
              {#if record.content.lanes[lane.id]}
                <a
                  class="mf-lane-link"
                  href={record.content.lanes[lane.id]}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {lane.label}
                </a>
              {/if}
            {/each}
          </div>
        {/if}

        <p class="expires">
          <span class="label">Expires</span>
          {formatExpiry(record.expiresAt, now)}
        </p>

        {#if isOwner}
          <div class="owner-actions">
            {#if record.kind === 'mission'}
              <button class="owner-btn edit" disabled={locked} on:click={startEdit}>Edit</button>
            {/if}
            <button class="owner-btn marketing" data-onboarding="entity-marketing" disabled={locked} on:click={() => (showMarketing = true)}>{marketingLabel}</button>
            <button class="owner-btn delete" disabled={locked} on:click={requestDelete}>Delete</button>
          </div>
        {:else}
          <!-- Non-owner: same Marketing panel, just labelled "Share". -->
          <div class="owner-actions">
            <button class="owner-btn marketing" data-onboarding="entity-share" on:click={() => (showMarketing = true)}>{marketingLabel}</button>
          </div>
        {/if}
      </div>
    {/if}
  </div>

  {#if tourSteps}
    <Onboarding steps={tourSteps} align="left" on:close={onTourClose} />
  {/if}
{/if}

{#if timeModalValue}
  <TimeModal value={timeModalValue} on:close={() => (timeModalValue = null)} />
{/if}

{#if showMarketing && record}
  <Marketing
    domain={record.kind === 'mission' ? 'mission' : record.domain}
    author={record.author}
    dTag={record.dTag}
    title={marketingLabel}
    on:close={() => (showMarketing = false)}
  />
{/if}

<style>
  .time-button {
    background: none;
    border: none;
    padding: 0;
    color: inherit;
    font: inherit;
    text-align: inherit;
    text-decoration: underline dotted;
    cursor: pointer;
  }

  .backdrop {
    position: fixed;
    inset: 0;
    z-index: 40;
    background: rgba(0, 0, 0, 0.35);
  }

  /* Position, size and glass come from the global .modal-panel. */
  .modal-panel {
    color: #fff;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    z-index: 41;
  }

  /*
   * Hidden (not unmounted) while Location.svelte is open — same
   * reasoning as SwarmGovernance.svelte's .mission-card.picker-open:
   * visibility, not display:none, form state is plain component state
   * either way, and Location.svelte's own DOM lives in document.body
   * via its portal action so this never hides it too.
   */
  .modal-panel.picker-open {
    visibility: hidden;
  }

  /* Only this area scrolls — the ModalHeader (child of .modal-panel) stays put. */
  .scroll {
    flex: 1 1 auto;
    min-height: 0; /* required, otherwise a flex child cannot scroll */
    overflow-y: auto;
    overflow-x: hidden;
    overscroll-behavior: contain;
    padding: 14px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    scrollbar-width: thin;
    scrollbar-color: rgba(255, 255, 255, 0.28) transparent;
  }

  .scroll::-webkit-scrollbar {
    width: 6px;
  }

  .scroll::-webkit-scrollbar-thumb {
    background: rgba(255, 255, 255, 0.28);
    border-radius: 3px;
  }

  .scroll > * {
    flex-shrink: 0;
  }

  .title,
  .model {
    margin: 0;
    text-align: center;
    text-transform: capitalize;
  }

  .title {
    font-size: 1.2em;
    font-weight: 700;
  }

  .model {
    font-size: 0.8em;
    color: #8a8f98;
  }

  /* Rounded blocks, as in the LIVE cards. */
  .description,
  .group,
  .place,
  .mf-lane-link {
    border-radius: 16px;
    background: rgba(255, 255, 255, 0.1);
  }

  .description {
    margin: 0;
    padding: 12px 14px;
    font-size: 15px;
    line-height: 1.5;
  }

  .field {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1em;
    min-height: 44px;
    padding: 0 14px;
    font-size: 14px;
  }

  .field + .field {
    border-top: 1px solid rgba(255, 255, 255, 0.1);
  }

  .field .label {
    flex-shrink: 0;
    font-weight: 600;
  }

  .value {
    min-width: 0;
    text-align: right;
    overflow-wrap: anywhere;
  }

  /* Category ids are lower case; what people typed stays as they typed it. */
  .value.category {
    text-transform: capitalize;
  }

  .place {
    padding: 10px 14px;
  }

  .expires {
    margin: 0;
    text-align: center;
    font-size: 12px;
    color: #8a8f98;
  }

  .expires .label {
    margin-right: 6px;
  }

  .owner-actions {
    display: flex;
    gap: 8px;
  }

  .owner-btn {
    flex: 1;
    min-height: 48px;
    padding: 0;
    border: none;
    border-radius: 16px;
    font-weight: 600;
    font-size: 16px;
    cursor: pointer;
  }

  .owner-btn:disabled {
    opacity: 0.4;
    pointer-events: none;
  }

  .owner-btn.edit {
    background: rgba(255, 255, 255, 0.1);
    color: #fff;
  }
  .owner-btn.edit:hover,
  .owner-btn.edit:focus-visible {
    background: rgba(255, 255, 255, 0.16);
  }

  .owner-btn.marketing {
    background: linear-gradient(90deg, #335bf4, #2ae9c9);
    color: #06080c;
  }
  .owner-btn.marketing:hover,
  .owner-btn.marketing:focus-visible {
    filter: brightness(1.08);
  }

  .owner-btn.delete {
    background: transparent;
    border: 1px solid #ff6b6b;
    color: #ff6b6b;
  }
  .owner-btn.delete:hover,
  .owner-btn.delete:focus-visible {
    border-color: #ff6b6b;
    background: rgba(255, 107, 107, 0.12);
  }

  /* The links of a mission in the read-only view. The edit form is missions/MissionForm.svelte. */
  .mf-lanes-display {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
  }

  /* An odd one out takes the whole row. */
  .mf-lanes-display > :last-child:nth-child(odd) {
    grid-column: 1 / -1;
  }

  .mf-lane-link {
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 44px;
    color: #2ae9c9;
    font-size: 15px;
    font-weight: 600;
    text-decoration: none;
  }
  .mf-lane-link:hover,
  .mf-lane-link:focus-visible {
    background: rgba(255, 255, 255, 0.16);
  }

  @media (prefers-reduced-motion: no-preference) {
    .modal-panel {
      animation: slide-in 0.18s ease-out;
    }
  }
  @keyframes slide-in {
    from {
      opacity: 0;
      transform: translateY(-50%) translateX(12px);
    }
    to {
      opacity: 1;
      transform: translateY(-50%) translateX(0);
    }
  }

  /* Mobile/narrow viewports: the panel sits in the top half of the screen,
     centred, with the usual gap to the top and the sides. */
  @media (max-width: 700px) {
    .modal-panel {
      top: calc(var(--modal-gap) + env(safe-area-inset-top, 0px));
      left: 50%;
      transform: translateX(-50%);
      width: var(--modal-max-width);
      max-height: calc(50dvh - var(--modal-gap) - env(safe-area-inset-top, 0px));
    }

    /* The edit form needs the room: it is placed like every other window.
       While a location is picked it is hidden (.picker-open). */
    .modal-panel.editing {
      top: 50%;
      transform: translate(-50%, -50%);
      max-height: var(--modal-max-height);
    }
  }
  @media (max-width: 700px) and (prefers-reduced-motion: no-preference) {
    .modal-panel {
      animation: slide-in-mobile 0.18s ease-out;
    }
  }
  @keyframes slide-in-mobile {
    from {
      opacity: 0;
      transform: translateX(-50%) scale(0.96);
    }
    to {
      opacity: 1;
      transform: translateX(-50%) scale(1);
    }
  }
</style>
