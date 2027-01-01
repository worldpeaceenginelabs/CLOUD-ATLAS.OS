<script lang="ts">
  // onboarding/FirstStart.svelte
  // -----------------------------------------------------------------------
  // What the app shells ask on the first start, in front of the splash:
  // start fresh or bring a key (step 'choose'), then back the key up
  // (step 'backup'). Dumb: it shows `$appStore.firstStart` and asks the named
  // functions of deviceStore.ts for what the person taps; keyManager.ts holds
  // the rules. The splash shows through the dark glass and cannot be reached
  // until this is done.
  // -----------------------------------------------------------------------
  import { strings } from '../strings';
  import KeyBackup from '../profile/KeyBackup.svelte';
  import { appStore, setFirstStart, setFirstStartError } from '../orchestrator/appStore';
  import { startFresh, useOwnKey } from '../orchestrator/deviceStore';

  $: step = $appStore.firstStart?.step;
  /** Why the key just entered was rejected, or a new key could not be saved. */
  $: importError = $appStore.firstStart?.error ?? null;

  let importing = false;
  let input = '';
  let saved = false;

  function restore() {
    const value = input.trim();
    if (value) void useOwnKey(value);
  }
</script>

<div class="backdrop">
  <div class="card glass-window" role="dialog" aria-modal="true" aria-label={strings.firstStart.heading}>
    <h2>{strings.firstStart.heading}</h2>

    {#if step === 'choose'}
      <p class="info">{strings.firstStart.info}</p>

      {#if importError}
        <p class="glass-error">{importError === 'invalid' ? strings.profile.importInvalid : strings.profile.importFailed}</p>
      {/if}

      {#if importing}
        <input
          class="glass-input glass-mono"
          type="password"
          autocomplete="off"
          spellcheck="false"
          placeholder={strings.profile.importPlaceholder}
          aria-label={strings.firstStart.haveKey}
          bind:value={input}
        />
        <div class="glass-row">
          <button class="glass-button" on:click={() => { importing = false; setFirstStartError(null); }}>{strings.firstStart.back}</button>
          <button class="glass-button primary" disabled={!input.trim()} on:click={restore}>{strings.profile.importButton}</button>
        </div>
      {:else}
        <div class="glass-row column">
          <button class="glass-button primary" on:click={() => void startFresh()}>{strings.firstStart.fresh}</button>
          <button class="glass-button" on:click={() => { importing = true; setFirstStartError(null); }}>{strings.firstStart.haveKey}</button>
        </div>
      {/if}
    {:else}
      <p class="info">{strings.firstStart.backupInfo}</p>
      <KeyBackup />
      <label class="saved">
        <input type="checkbox" bind:checked={saved} />
        {strings.firstStart.saved}
      </label>
      <div class="glass-row">
        <button class="glass-button primary" disabled={!saved} on:click={() => setFirstStart(null)}>{strings.firstStart.continue}</button>
      </div>
    {/if}
  </div>
</div>

<style>
  /* Above the splash; it shows through, darkened and blurred. */
  .backdrop {
    position: fixed;
    inset: 0;
    z-index: 1200;
    display: flex;
    align-items: center;
    justify-content: center;
    background: rgba(0, 0, 0, 0.55);
    backdrop-filter: blur(6px);
    -webkit-backdrop-filter: blur(6px);
  }

  .card {
    box-sizing: border-box;
    width: min(26em, 100%);
    max-height: 100%;
    overflow-y: auto;
    padding: 1.4em;
    color: #fff;
    font: 1em -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
  }

  h2 {
    margin: 0 0 0.6em;
    font-size: 1.25em;
  }

  .info {
    margin: 0 0 0.8em;
    font-size: 0.9em;
    line-height: 1.45;
    color: rgba(255, 255, 255, 0.8);
  }

  .column {
    flex-direction: column;
  }

  .saved {
    display: flex;
    align-items: center;
    gap: 0.6em;
    margin-top: 1em;
    font-size: 0.95em;
  }

  .saved input {
    width: 1.2em;
    height: 1.2em;
  }
</style>
