<script lang="ts">
  // DIAG: the diagnosis window (see liveDiag.ts): a card over the whole screen. It only shows what
  // liveDiag.ts puts together.
  import ModalHeader from '../shared/ModalHeader.svelte';
  import {
    liveDiag, diagShown, diagView, diagSaved, diagKey, diagTyped, diagClose, diagRefresh, diagSave, runConnectionTest,
    headText, diagOverview, diagRows, relayStateText, logText, deviceText, blacklistText, outboxText, DIAG_COLUMNS,
  } from './liveDiag';

  const TABS = ['Relays', 'Device', 'Blacklist', 'Outbox'] as const;
  let tab: (typeof TABS)[number] = 'Relays';

  const isField = (t: EventTarget | null): t is HTMLInputElement | HTMLTextAreaElement =>
    t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement;

  // A field reports what it holds; counting its keys too would count them twice.
  function onKey(e: KeyboardEvent) {
    if (!isField(e.target)) diagKey(e.key);
  }

  function onInput(e: Event) {
    if (isField(e.target)) diagTyped(e.target.value);
  }

  function show(next: typeof tab) {
    tab = next;
    void diagRefresh();
  }

  $: if ($diagShown) void diagRefresh();
</script>

<svelte:window on:keydown|capture={onKey} on:input|capture={onInput} />

{#if $diagShown}
  <div class="modal-panel diag">
    <ModalHeader title="Diagnosis" onClose={diagClose} />

    <div class="body">
      <div class="bar">
        {#each TABS as name}
          <button type="button" class:on={tab === name} on:click={() => show(name)}>{name}</button>
        {/each}
        <button type="button" class="save" on:click={diagSave}>Save</button>
        <span>{$diagSaved}</span>
      </div>

      {#if $diagView}
        <div class="head">{headText($diagView.head)}</div>

        {#if tab === 'Relays'}
          <div class="overview">
            {#each diagOverview($liveDiag) as [label, value]}
              <div>{label}: <strong>{value}</strong></div>
            {/each}
            <button type="button" disabled={$liveDiag.testing} on:click={runConnectionTest}>Connection test</button>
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
            <pre>{relayStateText($diagView.data, $diagView.head.time)}

Log:
{logText($liveDiag.lines)}</pre>
          </div>
        {:else}
          <div class="log">
            <pre>{tab === 'Device'
                ? deviceText($diagView.data, $diagView.head.pubkey, $liveDiag.seen)
                : tab === 'Blacklist'
                  ? blacklistText($diagView.data)
                  : outboxText($diagView.data, $diagView.head.pubkey)}</pre>
          </div>
        {/if}
      {/if}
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

  .bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }

  .save {
    margin-left: auto;
  }

  button.on {
    background: rgba(255, 255, 255, 0.25);
  }

  .head {
    white-space: pre-wrap;
    word-break: break-all;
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
    padding: 8px;
    overflow: auto;
    white-space: pre-wrap;
    word-break: break-all;
  }
</style>
