<script lang="ts">
  // DIAG: temporary status window for LIVE (see liveDiag.ts). Mobile: at the bottom, desktop: on the right.
  import { liveDiag, diagShown, diagKey, diagTyped, diagText, DIAG_VERSION } from './liveDiag';

  let open = true;
  let copied = '';
  let text: HTMLPreElement;

  const isField = (t: EventTarget | null): t is HTMLInputElement | HTMLTextAreaElement =>
    t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement;

  // A field reports what it holds; counting its keys too would count them twice.
  function onKey(e: KeyboardEvent) {
    if (!isField(e.target)) diagKey(e.key);
  }

  function onInput(e: Event) {
    if (isField(e.target)) diagTyped(e.target.value);
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(diagText($liveDiag));
      copied = 'Kopiert';
    } catch {
      // No clipboard: select the text, so it can be copied by hand.
      getSelection()?.selectAllChildren(text);
      copied = 'Markiert';
    }
    setTimeout(() => (copied = ''), 2000);
  }
</script>

<svelte:window on:keydown|capture={onKey} on:input|capture={onInput} />

{#if $diagShown}
  <div class="diag" class:closed={!open}>
    <div class="head">
      <strong>{DIAG_VERSION}</strong>
      {#if open}
        <button type="button" on:click={copy}>{copied || 'Kopieren'}</button>
      {/if}
      <button type="button" on:click={() => (open = !open)}>{open ? 'Zu' : 'Auf'}</button>
    </div>
    {#if open}
      <pre bind:this={text}>{diagText($liveDiag)}</pre>
    {/if}
  </div>
{/if}

<style>
  /* Always on the side the ride's own card (LiveOverlay) is not on:
     desktop: the card is at the bottom, this window at the top;
     mobile (up to 700 px, like the card): the card is at the top, this window at the bottom. */
  .diag {
    position: fixed;
    z-index: 10002; /* above every window, as the page had it before the windows moved into the workspace */
    top: 5px;
    right: 8px;
    width: min(26em, 40vw);
    height: 32vh;
    display: flex;
    flex-direction: column;
    background: rgba(10, 12, 18, 0.94);
    border: 1px solid #ffd27a;
    border-radius: 10px;
    color: #fff;
    font: 12px ui-monospace, Menlo, Consolas, monospace;
  }

  .diag.closed {
    width: auto;
    height: auto;
  }

  @media (max-width: 700px) {
    .diag {
      top: auto;
      left: 5px;
      right: 5px;
      bottom: 5px;
      width: auto;
    }

    .diag.closed {
      left: auto;
    }
  }

  .head {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 8px;
  }

  .head strong {
    flex: 1;
    color: #ffd27a;
  }

  button {
    border: 1px solid rgba(255, 255, 255, 0.4);
    border-radius: 999px;
    background: transparent;
    color: #fff;
    font: inherit;
    padding: 4px 12px;
  }

  pre {
    flex: 1;
    min-height: 0;
    margin: 0;
    padding: 0 8px 8px;
    overflow: auto;
    white-space: pre-wrap;
    word-break: break-all;
    user-select: text;
    -webkit-user-select: text;
  }
</style>
