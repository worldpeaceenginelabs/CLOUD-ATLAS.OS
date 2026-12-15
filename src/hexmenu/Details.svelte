<script>
  import { createEventDispatcher } from 'svelte';
  import CloseButton from '../shared/CloseButton.svelte';
  import { OFFER_INTERACTION_OPTIONS, SEARCH_INTERACTION_OPTIONS, VEHICLE_DETAIL_MAX } from './domains';
  import { supportedTimeZones, deviceTimeZone, zonedFromLocalDateTime } from '../orchestrator/SharedValidationRules';
  import TimeModal from '../shared/TimeModal.svelte';

  // The entered time as a moment (local time with offset), for the three-way view; null if nothing valid is entered.
  let timeModalValue = null;

  function showTimes() {
    if (!values.date) return;
    timeModalValue = zonedFromLocalDateTime(values.date, values.timeZone || deviceZone);
  }

  // The time zone the date and time above are meant in: the place the event
  // happens in, which is not always where the person typing is. Defaults to
  // the zone of this device.
  const deviceZone = deviceTimeZone();
  const zones = supportedTimeZones().includes(deviceZone)
    ? supportedTimeZones()
    : [deviceZone, ...supportedTimeZones()];

  // schema: one entry from formSchema.ts, or null/undefined if the
  // current model/ride-type has no schema — Details renders a small
  // fallback instead of guessing at fields.
  export let schema = null;

  // values: the field state, lifted and owned by the parent (HexMenu),
  // same pattern as Anypay's `selected` — Details never holds its own
  // copy, it only dispatches what changed and lets the parent decide
  // what to do with it.
  export let values = {};

  // 'offer' | 'search' — the in-person/online/both selector asks a different
  // question in each: what the offer IS, or how the searcher wants to take part.
  export let action = null;

  const dispatch = createEventDispatcher();

  $: interactionOptions =
    action === 'search' ? SEARCH_INTERACTION_OPTIONS : OFFER_INTERACTION_OPTIONS;

  function set(key, value) {
    dispatch('update', { key, value });
  }

  // The text of an unavailable option the person just tapped.
  let unavailableText = '';

  function pickCategory(opt) {
    const id = opt.id;
    if (opt.unavailable) {
      unavailableText = opt.unavailable;
      return;
    }
    unavailableText = '';
    if (schema.category.multi) {
      const cur = values.categoryIds || [];
      const next = cur.includes(id) ? cur.filter(x => x !== id) : [...cur, id];
      set('categoryIds', next);
    } else {
      set('categoryId', id);
    }
  }

  function onBackdrop(e) {
    if (e.target === e.currentTarget) dispatch('close');
  }
</script>

<div class="backdrop" on:click={onBackdrop}>
  <div class="modal" role="dialog" aria-modal="true" aria-label="Details">
    <CloseButton onClose={() => dispatch('close')} />

    <div class="scroll">
      {#if !schema}
        <h2>DETAILS</h2>
        <p class="hint">No fields defined for this model yet.</p>
      {:else}
        <h2>DETAILS</h2>
        <p class="hint">Fill in what applies, then close with ✕.</p>

        {#if schema.interactionMode}
          <p class="hint">
            {action === 'search' ? 'How do you want to take part?' : 'How can people take part?'}
          </p>

          <div class="mode-row">
            {#each interactionOptions as m}
              <button
                class="mode-opt"
                class:selected={values.interactionMode === m.id}
                on:click={() => set('interactionMode', m.id)}
              >{m.label}</button>
            {/each}
          </div>
        {/if}

        {#if schema.title}
          <label class="field-label" for="details-title">{schema.title.label} *</label>
          <input
            id="details-title"
            class="text-input"
            placeholder={schema.title.placeholder}
            value={values.title || ''}
            on:input={(e) => set('title', e.currentTarget.value)}
          />
        {/if}

        {#if schema.category}
          <span class="field-label">Category *</span>
          <div class="options">
            {#each schema.category.options as opt}
              <button
                class="option"
                class:unavailable={opt.unavailable}
                aria-disabled={opt.unavailable ? 'true' : undefined}
                class:selected={!opt.unavailable && (schema.category.multi
                  ? (values.categoryIds || []).includes(opt.id)
                  : values.categoryId === opt.id)}
                on:click={() => pickCategory(opt)}
              >
                <span class="opt-name">{opt.name}</span>
                {#if opt.description}<span class="opt-desc">{opt.description}</span>{/if}
              </button>
            {/each}
          </div>
          {#if unavailableText}
            <p class="notice">{unavailableText}</p>
          {/if}
        {/if}

        {#if schema.vehicle}
          <span class="field-label">Vehicle *</span>
          <div class="mode-row">
            {#each schema.vehicle.options as opt}
              <button class="mode-opt" class:selected={values.vehicle === opt.id} on:click={() => set('vehicle', opt.id)}>{opt.name}</button>
            {/each}
          </div>
          {#if schema.vehicle.remember}
            <p class="subtle">We remember your choice for next time.</p>
          {/if}
          {#if schema.vehicle.identify && values.vehicle}
            <label class="field-label" for="details-plate">Plate *</label>
            <input
              id="details-plate"
              class="text-input"
              type="text"
              maxlength={VEHICLE_DETAIL_MAX.plate}
              value={values.plate || ''}
              on:input={(e) => set('plate', e.currentTarget.value)}
            />
            <label class="field-label" for="details-color">Color</label>
            <input
              id="details-color"
              class="text-input"
              type="text"
              maxlength={VEHICLE_DETAIL_MAX.color}
              value={values.color || ''}
              on:input={(e) => set('color', e.currentTarget.value)}
            />
            <label class="field-label" for="details-model">Model</label>
            <input
              id="details-model"
              class="text-input"
              type="text"
              maxlength={VEHICLE_DETAIL_MAX.model}
              value={values.model || ''}
              on:input={(e) => set('model', e.currentTarget.value)}
            />
            <p class="subtle">Your rider sees this after the match, nobody else.</p>
          {/if}
        {/if}

        {#if schema.date}
          <label class="field-label" for="details-date">
            {schema.date.label || 'Date & Time'} (local time){schema.date.required ? ' *' : ''}
          </label>
          <input
            id="details-date"
            class="text-input"
            type="datetime-local"
            value={values.date || ''}
            on:input={(e) => set('date', e.currentTarget.value)}
          />
          <label class="field-label" for="details-timezone">Time zone of this date (where the event happens)</label>
          <select
            id="details-timezone"
            class="text-input"
            value={values.timeZone || deviceZone}
            on:change={(e) => set('timeZone', e.currentTarget.value)}
          >
            {#each zones as zone}
              <option value={zone}>{zone}</option>
            {/each}
          </select>
          <button class="option" type="button" disabled={!values.date} on:click={showTimes}>Show this time in UTC and in your time</button>
          {#if timeModalValue}
            <TimeModal value={timeModalValue} on:close={() => (timeModalValue = null)} />
          {/if}
          {#if !schema.date.required}
            <p class="subtle">Optional — leave empty for recurring or open-ended.</p>
          {/if}
        {/if}

        {#if schema.description}
          <label class="field-label" for="details-description">Description *</label>
          <textarea
            id="details-description"
            class="textarea"
            placeholder={schema.description.placeholder}
            value={values.description || ''}
            on:input={(e) => set('description', e.currentTarget.value)}
          ></textarea>
        {/if}

        {#if schema.contact}
          <label class="field-label" for="details-contact">Contact Link *</label>
          <input
            id="details-contact"
            class="text-input"
            placeholder="https://t.me/you or https://wa.me/123..."
            value={values.contact || ''}
            on:input={(e) => set('contact', e.currentTarget.value)}
          />
          <p class="subtle">{schema.contact.hint}</p>
        {/if}
      {/if}
    </div>
  </div>
</div>

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.6);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 999;
    padding: 24px 0;
  }

  .modal {
    position: relative;
    background: var(--glass-bg);
    backdrop-filter: var(--glass-blur);
    -webkit-backdrop-filter: var(--glass-blur);
    border: var(--glass-border);
    border-radius: var(--glass-radius);
    width: min(360px, calc(100vw - 40px));
    max-height: calc(100vh - 48px);

    /* Column: only .scroll scrolls, the CloseButton stays put. */
    display: flex;
    flex-direction: column;
    overflow: hidden;
    box-shadow: 0 20px 60px rgba(0, 0, 0, 0.5);
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
  }

  /* Only this area scrolls — the CloseButton (child of .panel) stays put. */
  .scroll {
    flex: 1 1 auto;
    min-height: 0; /* required, otherwise a flex child cannot scroll */
    overflow-y: auto;
    overflow-x: hidden;
    overscroll-behavior: contain;
    padding: 28px 24px 24px;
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

  h2 {
    margin: 0 0 6px;
    color: #fff;
    font-size: 1em;
    letter-spacing: 1.5px;
    text-align: center;
  }

  .hint {
    margin: 0 0 18px;
    color: #888;
    font-size: 0.78em;
    text-align: center;
  }

  .mode-row {
    display: flex;
    gap: 6px;
    margin-bottom: 18px;
  }
  .mode-opt {
    flex: 1;
    border: 1.5px solid #333;
    background: #111;
    color: #aaa;
    border-radius: 8px;
    padding: 8px 4px;
    font-size: 0.78em;
    font-weight: 600;
    cursor: pointer;
  }
  .mode-opt.selected {
    background: rgba(51, 91, 244, 0.38);
    border-color: #8fb0ff;
    color: #fff;
  }

  .field-label {
    display: block;
    margin: 14px 0 6px;
    color: #ccc;
    font-size: 0.8em;
    font-weight: 600;
  }

  .text-input, .textarea {
    width: 100%;
    box-sizing: border-box;
    background: #0d0d0d;
    border: 1px solid #333;
    border-radius: 8px;
    padding: 10px 12px;
    color: #fff;
    font-size: 0.9em;
    font-family: inherit;
  }
  .text-input::placeholder, .textarea::placeholder { color: #666; }
  .textarea { min-height: 80px; resize: vertical; }

  .subtle {
    margin: 6px 0 0;
    color: #777;
    font-size: 0.72em;
  }

  .options {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .option {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
    border: 1.5px solid;
    border-image: linear-gradient(90deg, #335bf4, #2ae9c9) 1;
    background: #111;
    color: #fff;
    border-radius: 10px;
    padding: 10px 12px;
    text-align: left;
    cursor: pointer;
    transition: background 0.2s;
  }
  .option.selected {
    background: rgba(51, 91, 244, 0.38);
    border-image: none;
    border-color: #8fb0ff;
  }
  .option.unavailable {
    border-image: none;
    border-color: #333;
    opacity: 0.45;
  }
  .notice {
    margin: 8px 0 0;
    color: #ffd27a;
    font-size: 0.8em;
    line-height: 1.4;
  }
  .opt-name {
    font-size: 0.9em;
    font-weight: 600;
    letter-spacing: 0.3px;
  }
  .opt-desc {
    font-size: 0.74em;
    color: #9aa4b2;
  }
</style>