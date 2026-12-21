<script lang="ts">
  // onboarding/FirstStart.svelte
  // -----------------------------------------------------------------------
  // What the app shells ask on the first start, in front of the splash:
  // start fresh or bring a key (`step` 'choose'), then back the key up
  // (`step` 'backup'). Dumb: it shows what it is given and dispatches
  // `fresh` / `restore` / `done`; keyManager.ts holds the rules and App.svelte
  // moves from step to step. The splash shows through the dark glass and
  // cannot be reached until this is done.
  // -----------------------------------------------------------------------
  import { createEventDispatcher } from 'svelte';
  import { strings } from '../strings';
  import KeyBackup from '../profile/KeyBackup.svelte';

  export let step: 'choose' | 'backup';
  /** Resolves with the secret key as `nsec…`. */
  export let loadNsec: () => Promise<string>;
  /** Set by the parent when the key just entered was rejected, or a new key could not be saved. */
  export let importError: 'invalid' | 'failed' | null = null;

  const dispatch = createEventDispatcher<{
    fresh: void;
    restore: { input: string };
    done: void;
    /** The person moved to the other view, so an error shown here no longer applies. */
    reset: void;
  }>();

  let importing = false;
  let input = '';
  let saved = false;

  function restore() {
    const value = input.trim();
    if (value) dispatch('restore', { input: value });
  }
</script>

<div class="backdrop">
  <div class="card glass-window" role="dialog" aria-modal="true" aria-label={strings.firstStart.heading}>
    <h2>{strings.firstStart.heading}</h2>

    {#if step === 'choose'}
      <p class="info">{strings.firstStart.info}</p>

      {#if importError}
        <p class="error">{importError === 'invalid' ? strings.profile.importInvalid : strings.profile.importFailed}</p>
      {/if}

      {#if importing}
        <input
          class="input mono"
          type="password"
          autocomplete="off"
          spellcheck="false"
          placeholder={strings.profile.importPlaceholder}
          aria-label={strings.firstStart.haveKey}
          bind:value={input}
        />
        <div class="row">
          <button class="button" on:click={() => { importing = false; dispatch('reset'); }}>{strings.firstStart.back}</button>
          <button class="button primary" disabled={!input.trim()} on:click={restore}>{strings.profile.importButton}</button>
        </div>
      {:else}
        <div class="row column">
          <button class="button primary" on:click={() => dispatch('fresh')}>{strings.firstStart.fresh}</button>
          <button class="button" on:click={() => { importing = true; dispatch('reset'); }}>{strings.firstStart.haveKey}</button>
        </div>
      {/if}
    {:else}
      <p class="info">{strings.firstStart.backupInfo}</p>
      <KeyBackup {loadNsec} />
      <label class="saved">
        <input type="checkbox" bind:checked={saved} />
        {strings.firstStart.saved}
      </label>
      <div class="row">
        <button class="button primary" disabled={!saved} on:click={() => dispatch('done')}>{strings.firstStart.continue}</button>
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
    padding: 1em;
    background: rgba(0, 0, 0, 0.55);
    backdrop-filter: blur(6px);
    -webkit-backdrop-filter: blur(6px);
  }

  .card {
    box-sizing: border-box;
    width: min(26em, 100%);
    max-height: calc(100dvh - 2em);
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

  .mono {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  }

  .input {
    box-sizing: border-box;
    width: 100%;
    padding: 10px 14px;
    background: rgba(255, 255, 255, 0.1);
    border: 1px solid transparent;
    border-radius: 16px;
    color: #fff;
  }

  .input:focus {
    outline: none;
    border-color: #2ae9c9;
  }

  .row {
    display: flex;
    gap: 8px;
    margin-top: 8px;
  }

  .row.column {
    flex-direction: column;
  }

  .button {
    flex: 1;
    min-height: 44px;
    padding: 0 1rem;
    border-radius: 16px;
    border: none;
    background: rgba(255, 255, 255, 0.1);
    color: #fff;
    font: inherit;
    font-size: 15px;
    font-weight: 600;
    cursor: pointer;
  }

  .button:hover,
  .button:focus-visible {
    background: rgba(255, 255, 255, 0.18);
  }

  .button:disabled {
    opacity: 0.4;
    pointer-events: none;
  }

  .button.primary {
    background: linear-gradient(90deg, #335bf4, #2ae9c9);
    color: #06080c;
  }

  .error {
    margin: 0.5rem 0 0;
    font-size: 0.8em;
    color: #ff7b72;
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
