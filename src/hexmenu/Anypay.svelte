<script>
  import { createEventDispatcher } from 'svelte';
  import ModalHeader from '../shared/ModalHeader.svelte';

  export let options = [];     // [{ id, label }] — always all 5, in fixed order
  export let available = [];   // ids that are enabled for the current domain/model
  export let selected = [];    // array of currently chosen ids (multi-select)

  const dispatch = createEventDispatcher();

  function pick(id) {
    if (!available.includes(id)) return; // greyed-out options aren't clickable
    dispatch('toggle', { id }); // parent flips membership in its own array; modal stays open
  }

  function onBackdrop(e) {
    if (e.target === e.currentTarget) dispatch('close');
  }
</script>

<div class="backdrop" on:click={onBackdrop}>
  <div class="modal" role="dialog" aria-modal="true" aria-label="AnyPay">
    <ModalHeader title="Anypay" onClose={() => dispatch('close')} />

    <div class="scroll">
      <p class="hint">Select any that apply, then close with ✕.</p>
      <div class="options">
        {#each options as opt}
          <button
            class="option"
            class:selected={selected.includes(opt.id)}
            class:disabled={!available.includes(opt.id)}
            disabled={!available.includes(opt.id)}
            on:click={() => pick(opt.id)}
          >
            {opt.label}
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
    background: var(--glass-bg);
    backdrop-filter: var(--glass-blur);
    -webkit-backdrop-filter: var(--glass-blur);
    border: var(--glass-border);
    border-radius: var(--glass-radius);
    width: min(340px, var(--modal-max-width));
    max-height: var(--modal-max-height);

    /* Column: only .scroll scrolls, the header stays put. */
    display: flex;
    flex-direction: column;
    overflow: hidden;
    box-shadow: 0 20px 60px rgba(0, 0, 0, 0.5);
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
  }

  /* Only this area scrolls — the ModalHeader (child of .modal) stays put. */
  .scroll {
    flex: 1 1 auto;
    min-height: 0; /* required, otherwise a flex child cannot scroll */
    overflow-y: auto;
    overflow-x: hidden;
    overscroll-behavior: contain;
    padding: 18px 24px 24px;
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
    gap: 10px;
  }

  .option {
    border: 1.5px solid;
    border-image: linear-gradient(90deg, #335bf4, #2ae9c9) 1;
    background: #111;
    color: #fff;
    border-radius: 10px;
    padding: 12px;
    font-size: 0.95em;
    font-weight: 600;
    letter-spacing: 0.5px;
    cursor: pointer;
    transition: opacity 0.2s, background 0.2s;
  }
  .option.selected {
    background: rgba(51, 91, 244, 0.38);
    border-image: none;
    border-color: #8fb0ff;
  }
  .option.disabled {
    opacity: 0.22;
    cursor: default;
    border-image: none;
    border-color: #444;
  }
</style>