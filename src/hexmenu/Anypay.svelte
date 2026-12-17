<script>
  import { createEventDispatcher } from 'svelte';
  import ModalHeader from '../shared/ModalHeader.svelte';
  import { strings } from '../strings';

  export let options = [];     // [{ id, label, comingSoon? }] — always all 5, in fixed order
  export let available = [];   // ids that are enabled for the current domain/model
  export let selected = [];    // array of currently chosen ids (multi-select)

  const dispatch = createEventDispatcher();

  function pick(id) {
    dispatch('toggle', { id }); // parent flips membership in its own array; modal stays open
  }

  function onBackdrop(e) {
    if (e.target === e.currentTarget) dispatch('close');
  }
</script>

<div class="backdrop" on:click={onBackdrop}>
  <div class="modal glass-window" role="dialog" aria-modal="true" aria-label="AnyPay">
    <ModalHeader title="Anypay" onClose={() => dispatch('close')} />

    <div class="scroll">
      <p class="hint">Select any that apply, then close with ✕.</p>
      <div class="options">
        {#each options as opt}
          <button
            class="option choice"
            class:selected={selected.includes(opt.id)}
            class:soon={opt.comingSoon}
            disabled={opt.comingSoon || !available.includes(opt.id)}
            on:click={() => pick(opt.id)}
          >
            {opt.label}
            {#if opt.comingSoon}<span class="soon-badge">{strings.comingSoon}</span>{/if}
          </button>
        {/each}
      </div>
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
  }

  .modal {
    position: relative;
    width: min(340px, var(--modal-max-width));
    max-height: var(--modal-max-height);

    /* Column: only .scroll scrolls, the header stays put. */
    display: flex;
    flex-direction: column;
    overflow: hidden;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
  }

  /* Only this area scrolls — the ModalHeader (child of .modal) stays put. */
  .scroll {
    flex: 1 1 auto;
    min-height: 0; /* required, otherwise a flex child cannot scroll */
    overflow-y: auto;
    overflow-x: hidden;
    overscroll-behavior: contain;
    padding: 14px;
    scrollbar-width: thin;
    scrollbar-color: rgba(255, 255, 255, 0.28) transparent;
  }

  .hint {
    margin: 0 0 18px;
    color: #888;
    font-size: 0.78em;
    text-align: center;
  }

  .options {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .option {
    padding: 8px 12px;
  }
</style>