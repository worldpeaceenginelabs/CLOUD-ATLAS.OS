<script lang="ts">
  // shared/ModalHeader.svelte
  // -----------------------------------------------------------------------
  // Header bar of every window: title in the middle, close button on the right.
  // The scrolling content follows below — the bar itself stays put.
  // Without `onClose` it only shows the title. Instead of the close button,
  // custom content can sit on the right (slot).
  // -----------------------------------------------------------------------
  import CloseButton from './CloseButton.svelte';

  export let title: string;
  export let onClose: (() => void) | undefined = undefined;
</script>

<div class="modal-header">
  <span class="side" />
  <h2 class="title">{title}</h2>
  <span class="side end">
    <slot>
      {#if onClose}
        <CloseButton position="relative" top="0" right="0" {onClose} />
      {/if}
    </slot>
  </span>
</div>

<style>
  /* Like the label on a file folder: darker glass, a dividing line below. */
  .modal-header {
    position: relative;
    z-index: 1;
    flex: 0 0 auto;
    display: grid;
    grid-template-columns: 1fr auto 1fr;
    align-items: center;
    gap: 0.5em;
    padding: 0.55em 0.9em;
    background: rgba(0, 0, 0, 0.28);
    border-bottom: 1px solid rgba(255, 255, 255, 0.25);
    color: #fff;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
  }

  .title {
    margin: 0;
    font-size: 0.85rem;
    font-weight: 700;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    text-align: center;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 100%;
  }

  .side {
    display: flex;
    align-items: center;
    min-height: 22px;
  }

  .side.end {
    justify-content: flex-end;
  }
</style>
