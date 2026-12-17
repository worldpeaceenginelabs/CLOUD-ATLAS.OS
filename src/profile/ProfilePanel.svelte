<script lang="ts">
  // profile/ProfilePanel.svelte
  // -----------------------------------------------------------------------
  // Who this device is: the public identity, the caller's own listings and
  // missions, and the means to back up or replace the key. Dumb: it reads
  // props and dispatches `open` / `importKey` / `reload` / `close`. It never
  // touches the key store or the app Store itself — the secret key is only
  // fetched, on click, through the `loadNsec` function the parent hands in,
  // and never lives in the Store.
  //
  // After an import the running app still uses the old key. `reloadRequired`
  // shows the notice with the reload button.
  // -----------------------------------------------------------------------
  import { createEventDispatcher, onMount } from 'svelte';
  import { getNow } from '../orchestrator/TimeSync';
  import { npubEncode } from 'nostr-tools/nip19';
  import { strings } from '../strings';
  import { LIMITS } from '../orchestrator/SharedValidationRules';
  import type { ListingRecord, MissionRecord } from '../orchestrator/appStore';
  import { formatExpiry } from '../shared/formatExpiry';
  import ModalHeader from '../shared/ModalHeader.svelte';

  // Snapshot of the validated time, taken when the panel opens.
  let now: number | null = null;
  onMount(async () => {
    now = await getNow();
  });

  export let ownPubkey: string | null = null;
  /** The caller's own listings / missions (the parent filters them by author). */
  export let listings: ListingRecord[] = [];
  export let missions: MissionRecord[] = [];
  export let reloadRequired = false;
  /** Set by the parent when the last import attempt was rejected. */
  export let importError: 'invalid' | 'failed' | null = null;
  /** Resolves with the secret key as `nsec…`. */
  export let loadNsec: () => Promise<string>;

  const dispatch = createEventDispatcher<{
    open: { id: string };
    importKey: { input: string };
    reload: void;
    close: void;
  }>();

  $: npub = ownPubkey ? npubEncode(ownPubkey) : null;

  let pubCopied = false;
  let pubCopyFailed = false;

  let nsec = '';
  let exportFailed = false;
  let copied = false;
  let copyFailed = false;
  let importInput = '';

  /** The block with the keys starts folded. */
  let keysOpen = false;

  $: if (reloadRequired) {
    // The reload notice must not stay hidden in the folded block.
    keysOpen = true;
    importInput = '';
    nsec = '';
  }

  function titleOf(record: ListingRecord | MissionRecord): string {
    const title = (record.content as Record<string, unknown>)?.title;
    if (typeof title === 'string' && title) return title;
    return record.kind === 'listing' ? record.domain : 'Mission';
  }

  async function showKey() {
    exportFailed = false;

    try {
      nsec = await loadNsec();
    } catch (error) {
      console.warn('[ProfilePanel] Could not load the key:', error);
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
      console.warn('[ProfilePanel] Clipboard unavailable:', error);
      copied = false;
      copyFailed = true;
    }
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

    dispatch('importKey', { input });
  }
</script>

<div class="modal-panel profile" role="dialog" aria-label={strings.profile.heading}>
  <ModalHeader title={strings.profile.heading} onClose={() => dispatch('close')} />

  <div class="scroll">
    <section class="block">
      <h3 class="subheading first">{strings.profile.listingsHeading} ({listings.length} {strings.profile.limitOf} {LIMITS.listing})</h3>
      {#if listings.length}
        <div class="items">
          {#each listings as record (record.id)}
            <button class="item" on:click={() => dispatch('open', { id: record.id })}>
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
            <button class="item mission" on:click={() => dispatch('open', { id: record.id })}>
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
          <button class="button primary" on:click={() => dispatch('reload')}>{strings.profile.reload}</button>
        </div>
      {/if}
      {/if}
    </section>
  </div>
</div>

<style>
  /* Placement like the search result list: the half of the screen that belongs
     to the HexMenu (left in landscape, top in portrait), same distance to the
     edges as the corner buttons. Glass, header and the column come from the
     global .modal-panel. Below EntityDetails (z-index 40): a record opened from
     a row appears on top, the profile stays open. */
  .profile {
    --gap: var(--edge-gap, 10px);
    --btn: 40px; /* corner-btn size in App.svelte */

    top: calc(var(--gap) + env(safe-area-inset-top, 0px));
    left: var(--gap);
    transform: none;
    z-index: 30;
    width: min(520px, calc(50vw - 2 * var(--gap)));
    /* leaves room at the bottom for the About button (bottom left) */
    max-height: calc(
      100dvh - (var(--gap) + env(safe-area-inset-top, 0px)) -
        (2 * var(--gap) + var(--btn) + env(safe-area-inset-bottom, 0px))
    );
    color: #fff;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
  }

  @media (orientation: portrait) {
    .profile {
      width: auto;
      right: var(--gap);
      max-height: calc(50dvh - (var(--gap) + env(safe-area-inset-top, 0px)) - var(--gap));
    }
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
