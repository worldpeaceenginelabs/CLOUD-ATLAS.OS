<script lang="ts">
  // profile/KeyBackup.svelte
  // -----------------------------------------------------------------------
  // The private key to back up: show it, copy it, hide it. Dumb: the secret
  // key is only fetched, on click, through the `loadNsec` function the parent
  // hands in, and lives only here, as long as it is shown.
  // Used by the profile panel and by the first start (FirstStart.svelte).
  // -----------------------------------------------------------------------
  import { strings } from '../strings';

  /** Resolves with the secret key as `nsec…`. */
  export let loadNsec: () => Promise<string>;

  let nsec = '';
  let exportFailed = false;
  let copied = false;
  let copyFailed = false;

  async function showKey() {
    exportFailed = false;

    try {
      nsec = await loadNsec();
    } catch (error) {
      console.warn('[KeyBackup] Could not load the key:', error);
      exportFailed = true;
    }
  }

  function hideKey() {
    nsec = '';
    copied = false;
    copyFailed = false;
  }

  async function copyKey() {
    try {
      await navigator.clipboard.writeText(nsec);
      copied = true;
      copyFailed = false;
      setTimeout(() => (copied = false), 2000);
    } catch (error) {
      console.warn('[KeyBackup] Clipboard unavailable:', error);
      copied = false;
      copyFailed = true;
    }
  }
</script>

<h3 class="subheading">{strings.profile.keyHeading}</h3>
<p class="warning">{strings.profile.keyWarning}</p>

{#if nsec}
  <input class="input mono" type="text" readonly value={nsec} aria-label={strings.profile.keyHeading} on:click={(e) => e.currentTarget.select()} />
  <div class="row">
    <button class="button" on:click={copyKey}>{copied ? strings.profile.keyCopied : strings.profile.keyCopy}</button>
    <button class="button" on:click={hideKey}>{strings.profile.keyHide}</button>
  </div>
  {#if copyFailed}
    <p class="error">{strings.profile.keyCopyFailed}</p>
  {/if}
{:else}
  <div class="row">
    <button class="button" on:click={showKey}>{strings.profile.keyShow}</button>
  </div>
{/if}

{#if exportFailed}
  <p class="error">{strings.profile.keyExportFailed}</p>
{/if}

<style>
  .subheading {
    margin: 18px 0 8px;
    font-size: 15px;
  }

  .mono {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  }

  .warning {
    margin: 0 0 0.6rem;
    font-size: 0.8em;
    line-height: 1.45;
    color: rgba(255, 255, 255, 0.65);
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

  .error {
    margin: 0.5rem 0 0;
    font-size: 0.8em;
    color: #ff7b72;
  }
</style>
