<script lang="ts">
  // profile/KeyBackup.svelte
  // -----------------------------------------------------------------------
  // The private key to back up: show it, copy it, hide it. Dumb: the secret
  // key is only fetched, on click, with `exportNsec` (keyManager.ts), and
  // lives only here, as long as it is shown. Never in the Store.
  // Used by the profile panel and by the first start (FirstStart.svelte).
  // -----------------------------------------------------------------------
  import { strings } from '../strings';
  import { exportNsec } from '../orchestrator/keyManager';

  let nsec = '';
  let exportFailed = false;
  let copied = false;
  let copyFailed = false;

  async function showKey() {
    exportFailed = false;

    try {
      nsec = await exportNsec();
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

<h3 class="glass-subheading">{strings.profile.keyHeading}</h3>
<p class="glass-warning">{strings.profile.keyWarning}</p>

{#if nsec}
  <input class="glass-input glass-mono" type="text" readonly value={nsec} aria-label={strings.profile.keyHeading} on:click={(e) => e.currentTarget.select()} />
  <div class="glass-row">
    <button class="glass-button" on:click={copyKey}>{copied ? strings.profile.keyCopied : strings.profile.keyCopy}</button>
    <button class="glass-button" on:click={hideKey}>{strings.profile.keyHide}</button>
  </div>
  {#if copyFailed}
    <p class="glass-error">{strings.profile.keyCopyFailed}</p>
  {/if}
{:else}
  <div class="glass-row">
    <button class="glass-button" on:click={showKey}>{strings.profile.keyShow}</button>
  </div>
{/if}

{#if exportFailed}
  <p class="glass-error">{strings.profile.keyExportFailed}</p>
{/if}
