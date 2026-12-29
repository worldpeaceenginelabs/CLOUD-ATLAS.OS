<script lang="ts">
  // DIAG: temporary diagnosis window (see liveDiag.ts): a card over the whole screen.
  import ModalHeader from '../shared/ModalHeader.svelte';
  import { liveDiag, diagShown, diagKey, diagTyped, diagClose, diagOverview, diagRows, diagText, runConnectionTest, DIAG_COLUMNS, DIAG_VERSION } from './liveDiag';

  let copied = '';
  let body: HTMLDivElement;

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
      getSelection()?.selectAllChildren(body);
      copied = 'Markiert';
    }
    setTimeout(() => (copied = ''), 2000);
  }
</script>

<svelte:window on:keydown|capture={onKey} on:input|capture={onInput} />

{#if $diagShown}
  <div class="modal-panel diag">
    <ModalHeader title={DIAG_VERSION} onClose={diagClose} />

    <div class="body" bind:this={body}>
      <div class="overview">
        {#each diagOverview($liveDiag) as [label, value]}
          <div>{label}: <strong>{value}</strong></div>
        {/each}
        <button type="button" disabled={$liveDiag.testing} on:click={runConnectionTest}>Verbindungstest</button>
      </div>

      <div class="table">
        <table>
          <thead>
            <tr>
              {#each DIAG_COLUMNS as column}
                <th>{column}</th>
              {/each}
            </tr>
          </thead>
          <tbody>
            {#each diagRows($liveDiag) as row}
              <tr>
                {#each row as cell}
                  <td>{cell}</td>
                {/each}
              </tr>
            {/each}
          </tbody>
        </table>
      </div>

      <div class="log">
        <div class="log-head">
          <strong>Verlauf</strong>
          <button type="button" on:click={copy}>{copied || 'Kopieren'}</button>
        </div>
        <pre>{$liveDiag.lines.join('\n')}</pre>
      </div>
    </div>
  </div>
{/if}

<style>
  /* Placement and look: .modal-panel (glass.css), here over the whole screen and above every window. */
  .diag {
    z-index: 10002;
    width: 100%;
    height: 100%;
    color: #fff;
    text-align: left;
    font: 12px ui-monospace, Menlo, Consolas, monospace;
  }

  .body {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 10px 14px 14px;
    user-select: text;
    -webkit-user-select: text;
  }

  .overview {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 18px;
  }

  .table,
  .log {
    flex: 1;
    min-height: 0;
    border-radius: 16px;
    background: rgba(255, 255, 255, 0.1);
  }

  .table {
    overflow: auto;
  }

  table {
    width: 100%;
    border-collapse: collapse;
  }

  th,
  td {
    padding: 4px 8px;
    text-align: left;
    white-space: nowrap;
  }

  th {
    color: rgba(255, 255, 255, 0.65);
  }

  .log {
    display: flex;
    flex-direction: column;
  }

  .log-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 6px 8px;
  }

  button {
    border: 1px solid rgba(255, 255, 255, 0.4);
    border-radius: 999px;
    background: transparent;
    color: #fff;
    font: inherit;
    padding: 4px 12px;
    cursor: pointer;
  }

  button:disabled {
    opacity: 0.4;
    pointer-events: none;
  }

  pre {
    flex: 1;
    min-height: 0;
    margin: 0;
    padding: 0 8px 8px;
    overflow: auto;
    white-space: pre-wrap;
    word-break: break-all;
  }
</style>
