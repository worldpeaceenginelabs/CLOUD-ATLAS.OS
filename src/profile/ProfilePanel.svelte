<script lang="ts">
  // profile/ProfilePanel.svelte
  // -----------------------------------------------------------------------
  // Who this device is: the public identity, the caller's own listings and
  // missions, the relays, and the means to back up or replace the key. Dumb:
  // it reads the Store and asks it for what the person taps (openRecordById,
  // requestAddRelay, requestKeyImport, closeProfile); OverlayLayer.svelte
  // shows it. The secret
  // key is only fetched, on click, by KeyBackup.svelte, and never lives in
  // the Store.
  //
  // In the browser the block with the keys is left out: the key there is of
  // no use to take along or to replace.
  //
  // After an import the running app still uses the old key. `reloadRequired`
  // shows the notice with the reload button.
  // -----------------------------------------------------------------------
  import { onMount } from 'svelte';
  import { getNow } from '../orchestrator/TimeSync';
  import { npubEncode } from 'nostr-tools/nip19';
  import { strings } from '../strings';
  import { LIMITS } from '../orchestrator/SharedValidationRules';
  import {
    appStore, ownListings, ownMissions, openRecordById, requestAddRelay, requestKeyImport, closeProfile,
    type ListingRecord, type MissionRecord,
  } from '../orchestrator/appStore';
  import { shell } from '../shared/shell';
  import { formatExpiry } from '../shared/formatExpiry';
  import ModalHeader from '../shared/ModalHeader.svelte';
  import KeyBackup from './KeyBackup.svelte';

  // Snapshot of the validated time, taken when the panel opens.
  let now: number | null = null;
  onMount(async () => {
    now = await getNow();
  });

  $: ownPubkey = $appStore.ownPubkey;
  /** The caller's own listings / missions. */
  $: listings = $ownListings;
  $: missions = $ownMissions;
  $: reloadRequired = $appStore.reloadRequired;
  /** Set when the last import attempt was rejected. */
  $: importError = $appStore.keyImportError;
  /** In the browser the block with the keys is not shown. */
  const inBrowser = !shell();

  $: npub = ownPubkey ? npubEncode(ownPubkey) : null;

  let pubCopied = false;
  let pubCopyFailed = false;

  let importInput = '';

  /** The block with the relays starts folded. */
  let relaysOpen = false;
  let relayInput = '';

  $: relaysUsed = $appStore.relays.filter((r) => r.strikes === 0 && !r.blocked);
  $: relaysWithErrors = $appStore.relays.filter((r) => r.strikes > 0 || r.blocked);
  $: relayAdd = $appStore.relayAdd;
  // An added relay: the input is free for the next one.
  $: if (relayAdd?.result === 'added') relayInput = '';

  function addRelay() {
    const input = relayInput.trim();
    if (input) requestAddRelay(input);
  }

  /** The block with the keys starts folded. */
  let keysOpen = false;

  $: if (reloadRequired) {
    // The reload notice must not stay hidden in the folded block.
    keysOpen = true;
    importInput = '';
  }

  function titleOf(record: ListingRecord | MissionRecord): string {
    const title = (record.content as Record<string, unknown>)?.title;
    if (typeof title === 'string' && title) return title;
    return record.kind === 'listing' ? record.domain : 'Mission';
  }

  async function copyPubkey() {
    if (!npub) return;

    try {
      await navigator.clipboard.writeText(npub);
      pubCopied = true;
      pubCopyFailed = false;
      setTimeout(() => (pubCopied = false), 2000);
    } catch (error) {
      console.warn('[ProfilePanel] Clipboard unavailable:', error);
      pubCopied = false;
      pubCopyFailed = true;
    }
  }

  function importKey() {
    const input = importInput.trim();
    if (!input) return;

    requestKeyImport(input);
  }
</script>

<div class="modal-panel side profile" role="dialog" aria-label={strings.profile.heading}>
  <ModalHeader title={strings.profile.heading} onClose={closeProfile} />

  <div class="scroll">
    <section class="block">
      <h3 class="subheading first">{strings.profile.listingsHeading} ({listings.length} {strings.profile.limitOf} {LIMITS.listing})</h3>
      {#if listings.length}
        <div class="items">
          {#each listings as record (record.id)}
            <button class="item" on:click={() => openRecordById(record.id)}>
              <span class="item-title">{titleOf(record)}</span>
              <span class="item-meta">{record.domain} · expires {formatExpiry(record.expiresAt, now)}</span>
            </button>
          {/each}
        </div>
      {:else}
        <p class="warning">{strings.profile.listingsEmpty}</p>
      {/if}

    </section>

    <section class="block">
      <h3 class="subheading first">{strings.profile.missionsHeading} ({missions.length} {strings.profile.limitOf} {LIMITS.mission})</h3>
      {#if missions.length}
        <div class="items">
          {#each missions as record (record.id)}
            <button class="item mission" on:click={() => openRecordById(record.id)}>
              <span class="item-title">{titleOf(record)}</span>
              <span class="item-meta">expires {formatExpiry(record.expiresAt, now)}</span>
            </button>
          {/each}
        </div>
      {:else}
        <p class="warning">{strings.profile.missionsEmpty}</p>
      {/if}
    </section>

    <section class="block">
      <button class="fold" type="button" aria-expanded={relaysOpen} on:click={() => (relaysOpen = !relaysOpen)}>
        {strings.profile.relaysHeading}
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d={relaysOpen ? 'M6 15l6-6 6 6' : 'M6 9l6 6 6-6'} />
        </svg>
      </button>

      {#if relaysOpen}
      <h3 class="subheading">{strings.profile.relayAddHeading}</h3>
      <input
        class="input mono"
        type="text"
        inputmode="url"
        autocomplete="off"
        autocapitalize="off"
        spellcheck="false"
        placeholder={strings.profile.relayPlaceholder}
        aria-label={strings.profile.relayAddHeading}
        bind:value={relayInput}
      />
      <div class="row">
        <button class="button" disabled={!relayInput.trim() || relayAdd?.result === 'testing'} on:click={addRelay}>{strings.profile.relayAdd}</button>
      </div>

      {#if relayAdd}
        <p class={relayAdd.result === 'added' || relayAdd.result === 'testing' ? 'warning result' : 'error'}>
          {strings.profile.relayResult[relayAdd.result]}
        </p>
      {/if}

      <h3 class="subheading">{strings.profile.relaysUsedHeading} ({relaysUsed.length})</h3>
      <ul class="relays">
        {#each relaysUsed as relay (relay.url)}
          <li class="mono">{relay.url}</li>
        {/each}
      </ul>

      <h3 class="subheading">{strings.profile.relaysErrorsHeading} ({relaysWithErrors.length})</h3>
      <ul class="relays">
        {#each relaysWithErrors as relay (relay.url)}
          <li class="mono">
            {relay.url}
            <span class="strikes">
              {#if relay.strikes > 0}{relay.strikes} {relay.strikes === 1 ? strings.profile.relayStrike : strings.profile.relayStrikes}{/if}
              {#if relay.blocked}{strings.profile.relayBlocked}{/if}
            </span>
          </li>
        {/each}
      </ul>
      {/if}
    </section>

    {#if !inBrowser}
    <section class="block">
      <button class="fold" type="button" aria-expanded={keysOpen} on:click={() => (keysOpen = !keysOpen)}>
        {strings.profile.keysHeading}
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d={keysOpen ? 'M6 15l6-6 6 6' : 'M6 9l6 6 6-6'} />
        </svg>
      </button>

      {#if keysOpen}
      <h3 class="subheading">{strings.profile.pubkeyHeading}</h3>
      <p class="warning">{strings.profile.pubkeyInfo}</p>

      {#if ownPubkey && npub}
        <span class="label small">{strings.profile.pubkeyNpub}</span>
        <input
          class="input mono"
          type="text"
          readonly
          value={npub}
          aria-label={strings.profile.pubkeyNpub}
          on:click={(e) => e.currentTarget.select()}
        />
        <div class="row">
          <button class="button" on:click={copyPubkey}>
            {pubCopied ? strings.profile.keyCopied : strings.profile.keyCopy}
          </button>
        </div>

        {#if pubCopyFailed}
          <p class="error">{strings.profile.pubkeyCopyFailed}</p>
        {/if}
      {/if}

      <!-- After an import the key shown must not be the old one: the block starts again. -->
      {#key reloadRequired}
        <KeyBackup />
      {/key}

      <h3 class="subheading">{strings.profile.importHeading}</h3>
      <p class="warning">{strings.profile.importWarning}</p>
      <input
        class="input mono"
        type="password"
        autocomplete="off"
        spellcheck="false"
        placeholder={strings.profile.importPlaceholder}
        aria-label={strings.profile.importHeading}
        bind:value={importInput}
      />
      <div class="row">
        <button class="button" disabled={!importInput.trim()} on:click={importKey}>{strings.profile.importButton}</button>
      </div>

      {#if importError}
        <p class="error">
          {importError === 'invalid' ? strings.profile.importInvalid : strings.profile.importFailed}
        </p>
      {/if}

      {#if reloadRequired}
        <div class="reload">
          <p>{strings.profile.reloadNotice}</p>
          <button class="button primary" on:click={() => window.location.reload()}>{strings.profile.reload}</button>
        </div>
      {/if}
      {/if}
    </section>
    {/if}
  </div>
</div>

<style>
  /* Placement: .modal-panel.side (glass.css). Below EntityDetails (z-index 20): a record opened from
     a row appears on top, the profile stays open. */
  .profile {
    z-index: 19;
    color: #fff;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
  }

  /* Only this area scrolls — the ModalHeader (child of .modal-panel) stays put. */
  .scroll {
    flex: 1 1 auto;
    min-height: 0; /* required, otherwise a flex child cannot scroll */
    overflow-y: auto;
    overflow-x: hidden;
    overscroll-behavior: contain;
    padding: 14px;
    scrollbar-width: thin;
    scrollbar-color: rgba(255, 255, 255, 0.28) transparent;
  }

  /* Each section is a rounded block, as in the LIVE cards. */
  .block {
    padding: 12px;
    border-radius: 16px;
    background: rgba(255, 255, 255, 0.1);
  }

  .block + .block {
    margin-top: 10px;
  }

  .subheading {
    margin: 18px 0 8px;
    font-size: 15px;
  }

  .subheading.first {
    margin-top: 0;
  }

  .fold {
    display: flex;
    align-items: center;
    justify-content: space-between;
    width: 100%;
    min-height: 32px;
    padding: 0;
    border: none;
    background: none;
    color: #fff;
    font: inherit;
    font-size: 15px;
    font-weight: 700;
    cursor: pointer;
  }

  .label {
    color: rgba(255, 255, 255, 0.65);
  }

  .label.small {
    display: block;
    margin-bottom: 0.3rem;
    font-size: 0.78em;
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

  .button:disabled {
    opacity: 0.4;
    pointer-events: none;
  }

  .button.primary {
    background: linear-gradient(90deg, #335bf4, #2ae9c9);
    color: #06080c;
  }

  .items {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
  }

  .item {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
    width: 100%;
    padding: 10px 14px;
    text-align: left;
    background: rgba(255, 255, 255, 0.1);
    border: none;
    border-radius: 16px;
    color: #fff;
    font: inherit;
    cursor: pointer;
  }

  .item:hover,
  .item:focus-visible {
    background: rgba(255, 255, 255, 0.12);
  }

  .item-title {
    font-size: 15px;
    font-weight: 600;
    overflow-wrap: anywhere;
  }

  .item-meta {
    font-size: 0.75rem;
    color: rgba(255, 255, 255, 0.65);
  }

  .error {
    margin: 0.5rem 0 0;
    font-size: 0.8em;
    color: #ff7b72;
  }

  .result {
    margin-top: 0.5rem;
  }

  .relays {
    margin: 0;
    padding: 0;
    list-style: none;
    font-size: 0.75rem;
    line-height: 1.45;
    overflow-wrap: anywhere;
  }

  .relays li + li {
    margin-top: 4px;
  }

  .strikes {
    display: block;
    color: #ff7b72;
  }

  .reload {
    margin-top: 12px;
    padding: 0.8rem 1rem;
    border-radius: 10px;
    background: rgba(42, 233, 201, 0.12);
    border: 1px solid rgba(42, 233, 201, 0.45);
  }

  .reload p {
    margin: 0 0 0.6rem;
    font-size: 0.85em;
    line-height: 1.45;
  }
</style>
