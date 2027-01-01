<script context="module" lang="ts">
  export type LaneId = 'brainstorming' | 'meetanddo' | 'petition' | 'crowdfunding';

  /** The four links of a mission, in the order they are shown. */
  export const LANES: { id: LaneId; label: string; placeholder: string; required?: true }[] = [
    { id: 'brainstorming', label: 'Brainstorm', placeholder: 'https://… (required)', required: true },
    { id: 'meetanddo', label: 'Meet & do', placeholder: 'https://…' },
    { id: 'petition', label: 'Petition', placeholder: 'https://…' },
    { id: 'crowdfunding', label: 'Fund', placeholder: 'https://…' },
  ];
</script>

<script lang="ts">
  // missions/MissionForm.svelte
  // -----------------------------------------------------------------------
  // The mission form, in the style of the LIVE cards, for a new mission
  // (SwarmGovernance) and for editing one (EntityDetails). It only shows
  // what it is given and reports taps: saving, picking the location and the
  // rules stay with the caller. The font size of the fields is in app.css.
  // -----------------------------------------------------------------------
  import { createEventDispatcher } from 'svelte';
  import LocationSelected from '../hexmenu/LocationSelected.svelte';
  import { selectedCard } from '../hexmenu/Location';
  import { fieldProblem } from '../orchestrator/SharedValidationRules';
  import type { MissionLocation } from '../orchestrator/appStore';

  export let title: string;
  export let description: string;
  export let links: Record<LaneId, string>;
  export let location: MissionLocation | null;
  export let pickerOpen: boolean;
  export let submitLabel: string;
  export let submitDisabled: boolean;
  export let cancelable = false;
  /** Fields and buttons take no input. */
  export let locked = false;
  export let status: string | null = null;
  export let error: string | null = null;

  const dispatch = createEventDispatcher<{
    submit: void;
    cancel: void;
    change: void;
    pick: 'point' | 'area';
  }>();

  $: card = location ? selectedCard(location) : null;

  /** Why a typed field is not accepted, shown below it. */
  $: titleProblem = fieldProblem('title', title);
  $: descriptionProblem = fieldProblem('description', description);
</script>

<form class="mf" on:submit|preventDefault={() => dispatch('submit')}>
  <div class="glass-scroll mf-body">
    <!-- A disabled fieldset disables every input/button inside it at once. -->
    <fieldset class="mf-lock" disabled={locked}>
          <input
            id="mf-title" data-onboarding="m2-title"
            class="mf-field"
            type="text"
            aria-label="Title"
            bind:value={title}
            placeholder="Mission title"
          />
          {#if titleProblem}<p class="glass-error">{titleProblem}</p>{/if}

          <textarea
            id="mf-description"
            class="mf-field"
            rows="2"
            aria-label="Description"
            bind:value={description}
            placeholder="What is this mission about?"
          />
          {#if descriptionProblem}<p class="glass-error">{descriptionProblem}</p>{/if}

          <div class="mf-group" data-onboarding="m2-lanes">
            {#each LANES as lane}
              <label class="mf-row">
                <span>{lane.label}{lane.required ? ' *' : ''}</span>
                <input
                  id="mf-lane-{lane.id}"
                  type="text"
                  bind:value={links[lane.id]}
                  placeholder={lane.placeholder}
                />
              </label>
              {#if fieldProblem('link', links[lane.id])}<p class="glass-error">{fieldProblem('link', links[lane.id])}</p>{/if}
            {/each}
          </div>

          {#if location}
            <div class="mf-chosen">
              {#if $card}<LocationSelected cards={[$card]} />{/if}
              <button type="button" class="mf-change" on:click={() => dispatch('change')}>Change</button>
            </div>
          {:else if !pickerOpen}
            <div class="mf-tiles" data-onboarding="m2-location">
              <button type="button" class="mf-tile" on:click={() => dispatch('pick', 'point')}>
                <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round">
                  <path d="M12 21s7-6.2 7-11a7 7 0 1 0-14 0c0 4.8 7 11 7 11z" />
                  <circle cx="12" cy="10" r="2.5" />
                </svg>
                Pick Point
              </button>
              <button type="button" class="mf-tile" on:click={() => dispatch('pick', 'area')}>
                <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round">
                  <path d="M4 5h16v14H4z" />
                </svg>
                Pick Area
              </button>
            </div>
          {/if}
    </fieldset>
  </div>

  <div class="mf-foot">
    {#if status}
      <span class="mf-status">{status}</span>
    {/if}
    {#if error}
      <span class="mf-status mf-error">{error}</span>
    {/if}
    {#if cancelable}
      <button type="button" class="mf-cancel" disabled={locked} on:click={() => dispatch('cancel')}>Cancel</button>
    {/if}
    <button type="submit" class="mf-submit" data-onboarding="m2-submit" disabled={submitDisabled || locked}>
      {submitLabel}
    </button>
  </div>
</form>

<style>
  /* Fields scroll, the buttons below them stay. */
  .mf {
    display: flex;
    flex-direction: column;
    flex: 1 1 auto;
    min-height: 0; /* required, otherwise the body cannot scroll */
  }

  .mf-body {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 14px 14px 0;
  }

  .mf-body > * {
    flex-shrink: 0;
  }

  /* Wrapper only: the fieldset exists to disable its whole subtree at once. */
  .mf-lock {
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
    margin: 0;
    padding: 0;
    border: 0;
  }

  /* pointer-events: none also suppresses the hover highlights of the buttons inside. */
  .mf-lock:disabled {
    opacity: 0.55;
    pointer-events: none;
  }

  .mf-field,
  .mf-group,
  .mf-chosen,
  .mf-tile {
    border: none;
    border-radius: 16px;
    background: rgba(255, 255, 255, 0.1);
  }

  .mf-field {
    box-sizing: border-box;
    width: 100%;
    padding: 10px 14px;
    color: #fff;
    font-family: inherit;
    resize: none;
  }

  .mf-row {
    display: flex;
    align-items: center;
    gap: 10px;
    min-height: 44px;
    padding: 0 14px;
  }

  .mf-row ~ .mf-row {
    border-top: 1px solid rgba(255, 255, 255, 0.1);
  }

  /* The reason below a field: close to it, in line with its text. */
  .mf-lock > .glass-error {
    margin: -4px 0 0;
    padding: 0 14px;
  }

  .mf-group .glass-error {
    margin: 0;
    padding: 0 14px 8px;
  }

  .mf-row span {
    flex: 0 0 92px;
    font-size: 14px;
    font-weight: 600;
  }

  .mf-row input {
    flex: 1;
    min-width: 0;
    padding: 0;
    border: none;
    background: none;
    color: #fff;
    font-family: inherit;
  }

  .mf-field:focus,
  .mf-row:focus-within {
    outline: none;
    box-shadow: inset 0 0 0 1px #2ae9c9;
  }

  .mf-row input:focus {
    outline: none;
  }

  .mf-tiles {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
  }

  .mf-tile {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    min-height: 60px;
    padding: 0 8px;
    color: #fff;
    font-size: 16px;
    font-weight: 600;
  }

  .mf-tile svg {
    color: #2ae9c9;
  }

  .mf-tile:hover,
  .mf-tile:focus-visible {
    background: rgba(255, 255, 255, 0.16);
  }

  .mf-chosen {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    gap: 10px;
    padding: 9px 14px;
  }

  .mf-change {
    min-height: 44px;
    padding: 0 4px;
    border: none;
    background: none;
    color: #2ae9c9;
    font-size: 15px;
    font-weight: 600;
  }

  .mf-foot {
    flex: 0 0 auto;
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    padding: 12px 14px;
  }

  .mf-cancel,
  .mf-submit {
    min-height: 48px;
    border-radius: 16px;
    font-size: 16px;
    font-weight: 600;
  }

  .mf-cancel {
    padding: 0 1.2em;
    border: 1px solid rgba(255, 255, 255, 0.35);
    background: transparent;
    color: #fff;
  }

  .mf-submit {
    flex: 1;
    border: none;
    background: linear-gradient(90deg, #335bf4, #2ae9c9);
    color: #06080c;
  }

  .mf-submit:disabled {
    background: rgba(255, 255, 255, 0.1);
    color: rgba(255, 255, 255, 0.4);
    cursor: not-allowed;
  }

  .mf-status {
    width: 100%;
    color: #2ae9c9;
    font-size: 0.85rem;
    text-align: center;
  }

  .mf-status.mf-error {
    color: #ff6b6b;
  }

  /* Keeps the button's own outline under the pointer (app.css colors it blue). */
  .mf-cancel:hover,
  .mf-cancel:focus-visible {
    border-color: rgba(255, 255, 255, 0.35);
    background: rgba(255, 255, 255, 0.08);
  }

  .mf-cancel:disabled {
    opacity: 0.4;
  }
</style>
