<script lang="ts">
  // DIAG: the diagnosis window (see liveDiag.ts): a card over the whole screen. It only shows what
  // liveDiag.ts puts together.
  import ModalHeader from '../shared/ModalHeader.svelte';
  import {
    liveDiag, diagShown, diagView, diagSaved, diagKey, diagTyped, diagClose, diagRefresh, diagSave, runConnectionTest,
    headText, diagOverview, diagRows, relayStateText, logText, deviceText, blacklistText, outboxText, DIAG_COLUMNS,
    runEventTest, eventTestRows, EVENT_TEST_COLUMNS, runSwarmScan, diagDots,
    runRelayEvents, relayEventView, RELAY_EVENT_COLUMNS,
  } from './liveDiag';

  const TABS = ['Relays', 'Swarm', 'Device', 'Blacklist', 'Outbox'] as const;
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

  /** The picture the globe shows from far away: the whole world, longitude and latitude straight. */
  const WORLD = `${import.meta.env.BASE_URL}textures/blue-marble-1024.jpg`;

  $: dots = tab === 'Swarm' && $diagView ? diagDots($diagView.data, $liveDiag.swarm) : null;
  $: relayEvents =
    $diagView && $liveDiag.relayEvents.found
      ? relayEventView($liveDiag.relayEvents, $diagView.data, $diagView.head.relays, $diagView.head.time)
      : null;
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
            <button type="button" disabled={$liveDiag.testing} on:click={runEventTest}>Event test</button>
            <button type="button" disabled={$liveDiag.relayEvents.asking} on:click={runRelayEvents}>Relay events</button>
            {#if $liveDiag.relayEvents.note}
              <div>{$liveDiag.relayEvents.note}</div>
            {/if}
            {#if relayEvents}
              {#each relayEvents.totals as [label, value]}
                <div>{label}: <strong>{value}</strong></div>
              {/each}
            {/if}
            {#if $liveDiag.eventTest}
              <div>Relays tested: <strong>{$liveDiag.eventTest.results.length} of {$liveDiag.eventTest.total}</strong></div>
            {/if}
          </div>

          <div class="table">
            {#if relayEvents}
              <table>
                <thead>
                  <tr>
                    {#each RELAY_EVENT_COLUMNS as column}
                      <th>{column}</th>
                    {/each}
                  </tr>
                </thead>
                <tbody>
                  {#each relayEvents.rows as row}
                    <tr>
                      {#each row as cell}
                        <td>{cell}</td>
                      {/each}
                    </tr>
                  {/each}
                </tbody>
              </table>
            {/if}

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

            {#if $liveDiag.eventTest}
              <table>
                <thead>
                  <tr>
                    {#each EVENT_TEST_COLUMNS as column}
                      <th>{column}</th>
                    {/each}
                  </tr>
                </thead>
                <tbody>
                  {#each eventTestRows($liveDiag.eventTest.results) as row}
                    <tr>
                      {#each row as cell}
                        <td>{cell}</td>
                      {/each}
                    </tr>
                  {/each}
                </tbody>
              </table>
            {/if}
          </div>

          <div class="log">
            <pre>{relayStateText($diagView.data, $diagView.head.time)}

Log:
{logText($liveDiag.lines)}</pre>
          </div>
        {:else if tab === 'Swarm'}
          <div class="overview">
            <button type="button" disabled={$liveDiag.swarm.scanning} on:click={runSwarmScan}>Swarm-Scan</button>
            <div>{$liveDiag.swarm.note}</div>
          </div>

          <!-- Degrees are the drawing's own units: x is the longitude, y the latitude turned over. -->
          <svg class="world" viewBox="-180 -90 360 180" role="img" aria-label="World map">
            <image href={WORLD} x="-180" y="-90" width="360" height="180" preserveAspectRatio="none" />
            {#if dots}
              {#each dots.others as dot}
                <circle cx={dot.lon} cy={-dot.lat} r="1.5" fill="#22c55e" />
              {/each}
              {#if dots.own}
                <circle cx={dots.own.lon} cy={-dots.own.lat} r="1.5" fill="#ef4444" />
              {/if}
            {/if}
          </svg>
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

  .world {
    width: 100%;
    min-height: 0;
    border-radius: 16px;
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
