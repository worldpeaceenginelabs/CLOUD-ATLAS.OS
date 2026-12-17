<script lang="ts">
  import { onMount, onDestroy, createEventDispatcher } from 'svelte';
  import ModalHeader from '../shared/ModalHeader.svelte';
  import { createLocation, type Draft, type LocalBox, type LocalCoords, type PickupRule } from './Location';

  /**
   * A `transform` on ANY ancestor (e.g. a modal wrapper's own
   * centering transform) creates a new CSS containing block for
   * `position: fixed` descendants — this component's `left`/`top`
   * percentages would then resolve against that ancestor's box instead
   * of the viewport, wherever it happens to be mounted. Moving this
   * component's actual DOM node to document.body sidesteps that
   * entirely, regardless of which parent renders <Location>.
   */
  function portal(node: HTMLElement): { destroy(): void } {
    document.body.appendChild(node);
    return {
      destroy() {
        node.remove();
      }
    };
  }

  export let geometry: 'point' | 'route' | 'area' = 'point';
  /** A route as it was last confirmed: the dialog starts with its pickup, and with its drop it goes from the pickup straight to the preview. */
  export let initialFrom: LocalCoords | null = null;
  export let initialTo: LocalCoords | null = null;
  /** Without a rule the pickup may be anywhere. */
  export let pickup: PickupRule | null = null;

  const dispatch = createEventDispatcher<{
    confirm:
      | {
          geometry: 'point';
          point: { latitude: number; longitude: number };
        }
      | {
          geometry: 'route';
          from: { latitude: number; longitude: number };
          to: { latitude: number; longitude: number };
        }
      | {
          geometry: 'area';
          area: LocalBox;
        };
    cancel: void;
    /** The route as the dialog has it just now. */
    draft: Draft;
  }>();

  let searchInput: HTMLInputElement;

  // The dialog decides nothing: the controller does, and `view` says what to show.
  const location = createLocation({
    geometry,
    initialFrom,
    initialTo,
    pickup,
    blurSearch: () => searchInput?.blur(),
    onDraft: (draft) => dispatch('draft', draft),
    onConfirm: (result) => dispatch('confirm', result),
    onCancel: () => dispatch('cancel')
  });
  const view = location.view;

  onMount(() => {
    void location.start();
  });

  onDestroy(() => location.stop());
</script>

<div class="modal-panel" use:portal role="dialog" aria-modal="true" aria-label="Location">
  <ModalHeader title={$view.title} onClose={() => location.press('back')} />

  <div class="scroll">
    {#if $view.text}
      <p class={$view.error ? 'error' : 'hint'}>{$view.text}</p>
    {/if}

    {#if $view.search}
      {@const search = $view.search}
      <div class="search-wrapper">
        <svg class="search-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>
        </svg>
        <input
          bind:this={searchInput}
          class="search-input"
          type="text"
          placeholder="Search an address or place..."
          value={search.query}
          on:input={(e) => location.setQuery(e.currentTarget.value)}
          on:keydown={(e) => location.searchKey(e)}
          on:focus={() => location.searchFocus()}
          on:blur={() => location.searchBlur()}
          autocomplete="off"
        />
        {#if search.loading}
          <div class="search-spinner"></div>
        {/if}

        {#if search.open}
          <ul class="suggestions-list suggestions-down">
            {#each search.suggestions as suggestion, i}
              <li>
                <button
                  class="suggestion-item"
                  class:highlighted={i === search.selected}
                  on:mousedown|preventDefault={() => location.chooseSuggestion(i)}
                >
                  <svg class="suggestion-pin" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/>
                  </svg>
                  <span class="suggestion-text">{suggestion}</span>
                </button>
              </li>
            {/each}
          </ul>
        {:else if search.noResults}
          <div class="no-results suggestions-down">No results found</div>
        {/if}
      </div>
    {/if}

    {#if $view.cards.length}
      <!-- One box: the points one below the other, joined by a line that carries the distance. -->
      <div class="selectcard">
        {#each $view.cards as card, i}
          {#if i > 0}
            <span class="rail"><span class="line" /></span>
            <div><span class="ride">{$view.distance}</span></div>
          {/if}
          <span class="rail">
            {#if i > 0}<span class="stub" />{/if}
            <span class="dot" class:drop={i > 0} />
            {#if i < $view.cards.length - 1}<span class="line" />{/if}
          </span>
          <div>
            <span class="selected-label">{card.label}</span>
            {#if card.loading}
              <p class="address-loading">Looking up address...</p>
            {:else}
              <p class="address-display">{card.address}</p>
            {/if}
          </div>
        {/each}
      </div>
    {/if}

    <div class="actions">
      {#each $view.buttons as button}
        <button class={button.primary ? 'primary' : 'secondary'} on:click={() => location.press(button.id)}>
          {button.label}
        </button>
      {/each}
    </div>
  </div>
</div>

{#if $view.notice}
  <div class="zoom-required" use:portal>
    {$view.notice}
  </div>
{/if}
<style>
  /* Sits in the middle of the left half (top half on narrow screens) — the
     half the globe does not cover. Glass and the rest come from .modal-panel. */
  .modal-panel {
    top: 50%;
    left: 25%;
    transform: translate(-50%, -50%);
    z-index: 999;
    width: min(360px, 44vw);
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
  }

  @media (max-width: 700px) {
    .modal-panel {
      top: 25%;
      left: 50%;
      width: min(360px, var(--modal-max-width));
      max-height: calc(50dvh - 2 * var(--modal-gap) - env(safe-area-inset-top, 0px));
    }
  }

  /* Only this area scrolls — the ModalHeader (child of .modal-panel) stays put. */
  .scroll {
    flex: 1 1 auto;
    min-height: 0; /* required, otherwise a flex child cannot scroll */
    overflow-y: auto;
    overflow-x: hidden;
    overscroll-behavior: contain;
    padding: 12px 16px 16px;
    scrollbar-width: thin;
    scrollbar-color: rgba(255, 255, 255, 0.28) transparent;
  }

  .hint {
    margin: 0 0 18px;
    color: #888;
    font-size: 0.78em;
    text-align: center;
  }

  /* Address search – ported from LocationPicker.svelte */
  .search-wrapper {
    position: relative;
    display: flex;
    align-items: center;
    border-radius: 10px;
    background: var(--glass-bg-inset);
    border: var(--glass-border);
    -webkit-backdrop-filter: var(--glass-blur);
    backdrop-filter: var(--glass-blur);
    box-shadow: 0 4px 6px rgba(0, 0, 0, 0.1);
    margin: 0 0 18px;
  }

  .search-icon {
    position: absolute;
    left: 10px;
    color: rgba(255, 255, 255, 0.35);
    pointer-events: none;
    flex-shrink: 0;
  }

  .search-input {
    width: 100%;
    padding: 8px 32px 8px 30px;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.15);
    border-radius: 8px;
    font-size: 0.82rem;
    color: white;
    font-family: inherit;
    outline: none;
    transition: border-color 0.2s;
    box-sizing: border-box;
  }

  .search-input::placeholder {
    color: rgba(255, 255, 255, 0.3);
  }

  .search-input:focus {
    border-color: rgba(255, 255, 255, 0.35);
  }

  .search-spinner {
    position: absolute;
    right: 10px;
    width: 14px;
    height: 14px;
    border: 2px solid rgba(255, 255, 255, 0.15);
    border-top-color: rgba(255, 255, 255, 0.6);
    border-radius: 50%;
    animation: spin 0.6s linear infinite;
  }

  @keyframes spin {
    to { transform: rotate(360deg); }
  }

  /* Suggestions dropdown — opens downward here (search box sits near the
     top of the modal, not above a bottom toolbar like in LocationPicker). */
  .suggestions-down {
    position: absolute;
    left: 0;
    right: 0;
    top: calc(100% + 6px);
    z-index: 20;
  }

  .suggestions-list {
    list-style: none;
    margin: 0;
    padding: 4px 0;
    background: var(--glass-bg);
    backdrop-filter: var(--glass-blur);
    -webkit-backdrop-filter: var(--glass-blur);
    border: var(--glass-border);
    border-radius: 8px;
    max-height: 180px;
    overflow-y: auto;
    z-index: 10;
  }

  .suggestion-item {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    width: 100%;
    padding: 8px 10px;
    background: none;
    border: none;
    color: rgba(255, 255, 255, 0.8);
    font-size: 0.78rem;
    font-family: inherit;
    cursor: pointer;
    text-align: left;
    transition: background 0.15s;
    line-height: 1.35;
  }

  .suggestion-item:hover,
  .suggestion-item.highlighted {
    background: rgba(255, 255, 255, 0.1);
  }

  .suggestion-pin {
    flex-shrink: 0;
    margin-top: 1px;
    color: rgba(255, 255, 255, 0.4);
  }

  .suggestion-text {
    flex: 1;
    word-break: break-word;
  }

  .no-results {
    padding: 10px;
    font-size: 0.78rem;
    color: rgba(255, 255, 255, 0.35);
    text-align: center;
    background: var(--glass-bg);
    backdrop-filter: var(--glass-blur);
    -webkit-backdrop-filter: var(--glass-blur);
    border: var(--glass-border);
    border-radius: 8px;
  }

  /* The chosen points */
  .selectcard {
    display: grid;
    grid-template-columns: 10px minmax(0, 1fr);
    column-gap: 12px;
    margin: 0 0 12px;
  }

  .rail {
    display: flex;
    flex-direction: column;
    align-items: center;
  }

  .line,
  .stub {
    width: 2px;
    background: rgba(255, 255, 255, 0.25);
  }

  .line {
    flex: 1;
  }

  .stub {
    height: 3px;
  }

  .dot {
    flex: 0 0 10px;
    width: 10px;
    margin: 3px 0;
    border-radius: 50%;
    background: #2ae9c9;
  }

  .dot.drop {
    margin-top: 0;
    border-radius: 2px;
    background: #5b7cff;
  }

  .ride {
    display: inline-block;
    margin: 4px 0;
    padding: 3px 10px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.12);
    color: #fff;
    font-size: 0.8rem;
    font-weight: 600;
  }

  .selected-label {
    font-size: 0.72rem;
    font-weight: 600;
    color: rgba(255, 255, 255, 0.45);
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }

  .address-display {
    margin: 2px 0 0;
    font-size: 0.85rem;
    color: #fff;
    line-height: 1.4;
  }

  .address-loading {
    margin: 2px 0 0;
    font-size: 0.8rem;
    color: rgba(255, 255, 255, 0.3);
    font-style: italic;
  }

  /* The main button has a row of its own, the others share the next one. */
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
  }

  .actions button {
    flex: 1 1 40%;
  }

  .actions .primary {
    flex-basis: 100%;
  }

  button {
    border-radius: 10px;
    padding: 11px 12px;
    font-size: 0.9em;
    font-weight: 600;
    cursor: pointer;
  }

  .primary {
    border: 1.5px solid;
    border-image: linear-gradient(90deg, #335bf4, #2ae9c9) 1;
    background: #111;
    color: #fff;
  }

  .primary:hover {
    background: rgba(51, 91, 244, 0.38);
  }

  .secondary {
    background: #111;
    border: 1px solid #333;
    color: #aaa;
  }

  .secondary:hover {
    color: #fff;
    border-color: #666;
  }

  .error {
    color: #e05252;
    text-align: center;
  }

  .zoom-required {
    /* In the middle of the map: the right half in landscape. */
    position: fixed;
    top: 50%;
    left: 75%;
    transform: translate(-50%, -50%);
    z-index: 9999;

    padding: 10px 16px;
    background: var(--glass-bg);
    backdrop-filter: var(--glass-blur);
    -webkit-backdrop-filter: var(--glass-blur);
    border: var(--glass-border);
    border-radius: var(--glass-radius);


    color: rgba(255, 255, 255, 0.9);
    font-size: 0.9rem;
    white-space: nowrap;
  }

  /* Portrait: the map is the bottom half. */
  @media (orientation: portrait) {
    .zoom-required {
      top: 75%;
      left: 50%;
    }
  }

  /* Fullscreen: the map is the whole screen. */
  :global(body:has(.workspace.fullscreen)) .zoom-required {
    top: 50%;
    left: 50%;
  }
</style>
