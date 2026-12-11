<script lang="ts">
  // DIAG: temporary status window for LIVE (see liveDiag.ts). Mobile: at the bottom, desktop: on the right.
  import { liveDiag, diagText, DIAG_VERSION } from './liveDiag';

  let open = true;
  let copied = '';
  let text: HTMLPreElement;

  $: role = $liveDiag.info.Rolle;
  // A new session shows the window again.
  let seen = '';
  $: if (($liveDiag.info.Session ?? '') !== seen) {
    seen = $liveDiag.info.Session ?? '';
    open = true;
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

{#if role}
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
  .diag {
    position: fixed;
    z-index: 35;
    right: 8px;
    top: 4.5em;
    bottom: 5.5em;
    width: min(26em, 40vw);
    display: flex;
    flex-direction: column;
    background: rgba(10, 12, 18, 0.94);
    border: 1px solid #ffd27a;
    border-radius: 10px;
    color: #fff;
    font: 12px ui-monospace, Menlo, Consolas, monospace;
  }

  .diag.closed {
    top: auto;
    width: auto;
  }

  /* Phones and tablets (touch) get it at the bottom, whatever their width. */
  @media (max-width: 900px), (pointer: coarse) {
    .diag {
      left: 5px;
      right: 5px;
      bottom: 5px;
      top: auto;
      width: auto;
      height: 32vh;
    }

    .diag.closed {
      left: auto;
      height: auto;
    }
  }

  /* On a wide touch screen the ride's own card would sit under this window: it moves up. */
  @media (min-width: 701px) and (max-width: 900px), (min-width: 701px) and (pointer: coarse) {
    :global(body .live-overlay.live-overlay.live-overlay) {
      top: 5px;
      bottom: auto;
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
