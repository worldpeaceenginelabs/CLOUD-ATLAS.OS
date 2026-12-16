<script lang="ts">
  // shared/ModalHeader.svelte
  // -----------------------------------------------------------------------
  // Kopfleiste jedes Fensters: Titel in der Mitte, Schließen-Knopf rechts.
  // Darunter folgt der scrollende Inhalt — die Leiste selbst bleibt stehen.
  // Ohne `onClose` zeigt sie nur den Titel.
  // Mit `hint` (auch null) steht der Hinweis hinter dem Titel in derselben
  // Zeile; bei Platzmangel wird nur er gekürzt. Statt des Schließen-Knopfs
  // kann rechts ein eigener Inhalt stehen (Slot).
  // -----------------------------------------------------------------------
  import CloseButton from './CloseButton.svelte';

  export let title: string;
  export let onClose: (() => void) | undefined = undefined;
  export let hint: string | null | undefined = undefined;
</script>

<div class="modal-header" class:with-hint={hint !== undefined}>
  <span class="side" />
  <h2 class="title"><span class="name">{title}</span>{#if hint}<span class="hint">– {hint}</span>{/if}</h2>
  <span class="side end">
    <slot>
      {#if onClose}
        <CloseButton position="relative" top="0" right="0" {onClose} />
      {/if}
    </slot>
  </span>
</div>

<style>
  /* Wie das Etikett einer Akte: dunkleres Glas, unten eine Trennlinie. */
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

  /* Die Zeile braucht die ganze Breite: die Seiten sind nur so breit wie ihr Inhalt. */
  .with-hint {
    grid-template-columns: auto minmax(0, 1fr) auto;
  }

  .with-hint .title {
    display: flex;
    justify-content: center;
    align-items: baseline;
    gap: 0.4em;
  }

  .with-hint .name {
    flex: 0 0 auto;
  }

  .hint {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    font-size: 11px;
    font-weight: 400;
    letter-spacing: normal;
    text-transform: none;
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
