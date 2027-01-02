<script lang="ts">
  import { createEventDispatcher, onDestroy } from 'svelte';
  import ModalHeader from '../shared/ModalHeader.svelte';
  import { OFFER_INTERACTION_OPTIONS, SEARCH_INTERACTION_OPTIONS, VEHICLE_DETAIL_MAX, type CategoryOption, type DetailsConfig } from './domains';
  import { supportedTimeZones, deviceTimeZone, zonedFromLocalDateTime, fieldProblem } from '../orchestrator/SharedValidationRules';
  import { openTime, closeTime } from '../orchestrator/appStore';
  import { PRICE_REPORT_URL, priceLabel, type RideQuote } from '../live/livePrices';

  // The entered time as a moment (local time with offset), for the three-way view (shown by the OverlayLayer); nothing opens if no valid time is entered.
  function showTimes() {
    if (!values.date) return;
    const moment = zonedFromLocalDateTime(values.date, values.timeZone || deviceZone);
    if (moment) openTime(moment);
  }

  // The window goes, its time view goes with it.
  onDestroy(closeTime);

  // The time zone the date and time above are meant in: the place the event
  // happens in, which is not always where the person typing is. Defaults to
  // the zone of this device.
  const deviceZone = deviceTimeZone();
  const zones = supportedTimeZones().includes(deviceZone)
    ? supportedTimeZones()
    : [deviceZone, ...supportedTimeZones()];

  // schema: the current model's Details schema (domains.ts, detailsFor), or null if the
  // current model/ride-type has no schema — Details renders a small
  // fallback instead of guessing at fields.
  export let schema: DetailsConfig | null = null;

  // values: the field state, lifted and owned by the parent (HexMenu),
  // same pattern as Anypay's `selected` — Details never holds its own
  // copy, it only dispatches what changed and lets the parent decide
  // what to do with it.
  export let values: Record<string, any> = {};

  // 'offer' | 'search' — the in-person/online/both selector asks a different
  // question in each: what the offer IS, or how the searcher wants to take part.
  export let action: string | null = null;

  /** What the price field stands for; null where no price is asked. */
  export let quote: RideQuote | null = null;

  const dispatch = createEventDispatcher();

  $: interactionOptions =
    action === 'search' ? SEARCH_INTERACTION_OPTIONS : OFFER_INTERACTION_OPTIONS;

  /** Why a typed field is not accepted, shown below it. */
  $: titleProblem = fieldProblem('title', values.title);
  $: descriptionProblem = fieldProblem('description', values.description);
  $: contactProblem = fieldProblem('link', values.contact);

  function set(key: string, value: unknown) {
    dispatch('update', { key, value });
  }

  // The text of an unavailable option the person just tapped.
  let unavailableText = '';

  function pickCategory(opt: CategoryOption) {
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

  const PRICE_MODES = [{ id: 'own', name: 'Your Price' }, { id: 'fixed', name: 'Fixed' }] as const;

  function onBackdrop(e: MouseEvent) {
    if (e.target === e.currentTarget) dispatch('close');
  }
</script>

<div class="backdrop glass-backdrop" on:click={onBackdrop}>
  <div class="modal glass-window glass-dialog" role="dialog" aria-modal="true" aria-label="Details">
    <ModalHeader title="Details" onClose={() => dispatch('close')} />

    <div class="glass-scroll scroll">
      {#if !schema}
        <p class="hint">No fields defined for this model yet.</p>
      {:else}
        <p class="hint">Fill in what applies, then close with ✕.</p>

        {#if schema.interactionMode}
          <p class="hint">
            {schema.interactionHeading ?? (action === 'search' ? 'How do you want to take part?' : 'How can people take part?')}
          </p>

          <div class="mode-row">
            {#each interactionOptions as m}
              <button
                class="mode-opt choice"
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
          {#if titleProblem}<p class="glass-error">{titleProblem}</p>{/if}
        {/if}

        {#if schema.category}
          <span class="field-label">Category *</span>
          <div class="options">
            {#each schema.category.options as opt}
              <button
                class="option choice"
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
              <button class="mode-opt choice" class:selected={values.vehicle === opt.id} on:click={() => set('vehicle', opt.id)}>{opt.name}</button>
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
            <p class="subtle">Your rider sees this after the match, nobody else.</p>
          {/if}
        {/if}

        {#if quote}
          <label class="field-label" for="details-price">Price *</label>
          <div class="mode-row price-modes">
            {#each PRICE_MODES as m}
              <button class="mode-opt choice" class:selected={quote.mode === m.id} on:click={() => set('priceMode', m.id)}>{m.name}</button>
            {/each}
          </div>
          {#if quote.mode === 'own'}
            <div class="amount">
              <input
                id="details-price"
                class="text-input"
                type="text"
                inputmode="decimal"
                maxlength="15"
                value={values.price || ''}
                on:input={(e) => set('price', e.currentTarget.value)}
              />
              {#if quote.currency}<span class="currency">{quote.currency}</span>{/if}
            </div>
          {:else if quote.price !== null && quote.currency}
            <p class="fixed-price">{priceLabel(quote.price, quote.currency)}</p>
          {/if}
          {#if quote.problem}<p class="notice">{quote.problem}</p>{/if}
          {#if quote.mode === 'fixed'}
            <a class="report" href={PRICE_REPORT_URL} target="_blank" rel="noopener noreferrer">Price too high or too low? Tell us on GitHub</a>
          {/if}
        {/if}

        {#if schema.date?.dayOnly}
          <label class="field-label" for="details-date">{schema.date.label || 'Date & Time'}</label>
          <input
            id="details-date"
            class="text-input"
            type="date"
            value={values.day || ''}
            on:input={(e) => set('day', e.currentTarget.value)}
          />
        {:else if schema.date}
          <label class="field-label" for="details-date">{schema.date.label || 'Date & Time'} (local time) *</label>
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
          <button class="option choice" type="button" disabled={!values.date} on:click={showTimes}>Show this time in UTC and in your time</button>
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
          {#if descriptionProblem}<p class="glass-error">{descriptionProblem}</p>{/if}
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
          {#if contactProblem}<p class="glass-error">{contactProblem}</p>{/if}
          <p class="subtle">{schema.contact.hint}</p>
        {/if}
      {/if}
    </div>
  </div>
</div>

<style>
  .modal {
    width: min(360px, 100%);
  }

  .scroll {
    padding: 12px 14px 14px;
  }


  .hint {
    margin: 0 0 8px;
    color: #888;
    font-size: 0.78em;
    text-align: center;
  }

  .mode-row {
    display: flex;
    gap: 8px;
    margin-bottom: 12px;
  }
  .mode-opt {
    flex: 1;
    padding: 8px 4px;
  }
  .price-modes { margin-bottom: 8px; }
  .amount { display: flex; align-items: center; gap: 8px; }
  .amount .text-input { flex: 1; min-width: 0; font-size: 18px; font-weight: 700; }
  .currency { color: #ccc; font-size: 0.85em; font-weight: 600; }
  .fixed-price {
    margin: 0;
    padding: 8px;
    border-radius: 16px;
    background: rgba(255, 255, 255, 0.1);
    color: #fff;
    font-size: 22px;
    font-weight: 700;
    text-align: center;
  }
  .report { display: block; margin-top: 8px; color: #2ae9c9; font-size: 0.74em; text-align: center; }
  .field-label { display: block; margin: 10px 0 6px; color: #ccc; font-size: 0.8em; font-weight: 600; }

  .text-input, .textarea {
    width: 100%;
    box-sizing: border-box;
    background: rgba(255, 255, 255, 0.1);
    border: none;
    border-radius: 16px;
    padding: 10px 14px;
    color: #fff;
    font-family: inherit;
  }
  /* The list of a select opens without the glass behind it. */
  .text-input option { background: #0d0d0d; }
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
    gap: 6px;
  }

  .option {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 2px;
    padding: 8px 12px;
    text-align: center;
  }

  .notice {
    margin: 8px 0 0;
    color: #ffd27a;
    font-size: 0.8em;
    line-height: 1.4;
  }
  .opt-desc { font-size: 0.74em; font-weight: 400; color: #9aa4b2; }
  .option.selected .opt-desc { color: #06080c; }
</style>