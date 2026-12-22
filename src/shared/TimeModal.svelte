<script lang="ts">
  // -----------------------------------------------------------------------
  // TimeModal.svelte — the time of an event in three ways, centred on screen:
  //   1. the local time of the event's place (as it was entered),
  //   2. the same moment in UTC,
  //   3. the same moment in the local time of the person looking at it.
  // Plus "in 3 h" / "2 days ago", which asks `getNow()` once when it opens.
  //
  // Shown by OverlayLayer.svelte while `$appStore.timeModal` is set (openTime()
  // in appStore.ts); it closes itself through the Store.
  //
  // Converting needs no current time: the stored value is a fixed moment
  // (a local time with its offset), and the viewer's zone is a device
  // setting. Daylight saving follows the event's date, not today's.
  // -----------------------------------------------------------------------
  import { onMount } from 'svelte';
  import { describeLocalTime } from '../orchestrator/SharedValidationRules';
  import { getNow } from '../orchestrator/TimeSync';
  import { formatRelative } from './formatExpiry';
  import ModalHeader from './ModalHeader.svelte';
  import { appStore, closeTime } from '../orchestrator/appStore';

  /** A local time with its offset, e.g. `2027-01-15T18:00:00+01:00`. */
  let value = '';
  // The window is mounted only while a time is set; the last one stays while it closes.
  $: if ($appStore.timeModal) value = $appStore.timeModal;

  $: local = describeLocalTime(value);
  $: moment = new Date(value);
  $: valid = local !== null && !Number.isNaN(moment.getTime());

  $: utcText = valid
    ? `${moment.toLocaleString('en-GB', { timeZone: 'UTC', dateStyle: 'medium', timeStyle: 'short' })} UTC`
    : '';
  $: yoursText = valid
    ? moment.toLocaleString(undefined, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        timeZoneName: 'short',
      })
    : '';

  let relative: string | null = null;

  onMount(async () => {
    const now = await getNow();
    if (now !== null && valid) relative = formatRelative(Math.floor(moment.getTime() / 1000), now);
  });
</script>

<div class="backdrop" on:click|self={closeTime} role="presentation">
  <div class="modal glass-window" role="dialog" aria-label="Event time">
    <ModalHeader title="Time" onClose={closeTime} />

    <div class="scroll">
      {#if valid && local}
        <div class="row">
          <span class="label">Local time of the event</span>
          <span class="value">{local.date} {local.time} ({local.utc})</span>
        </div>
        <div class="row">
          <span class="label">UTC</span>
          <span class="value">{utcText}</span>
        </div>
        <div class="row">
          <span class="label">Your local time</span>
          <span class="value">{yoursText}</span>
        </div>
        {#if relative}
          <div class="relative">{relative}</div>
        {/if}
      {:else}
        <div class="row"><span class="value">This time cannot be shown.</span></div>
      {/if}
    </div>
  </div>
</div>

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    /* Above every window, also the menu's (9999): Details opens it too. */
    z-index: 10000;
    display: flex;
    align-items: center;
    justify-content: center;
    background: rgba(0, 0, 0, 0.45);
  }

  .modal {
    position: relative;
    min-width: 260px;
    max-width: var(--modal-max-width);
    max-height: var(--modal-max-height);
    color: #fff;
    text-align: center;

    /* Column: only .scroll scrolls, the header stays put. */
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }

  .scroll {
    flex: 1 1 auto;
    min-height: 0; /* required, otherwise a flex child cannot scroll */
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 18px 22px 20px;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .row {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .label {
    font-size: 12px;
    opacity: 0.65;
  }

  .value {
    font-size: 16px;
  }

  .relative {
    font-size: 13px;
    opacity: 0.8;
  }
</style>
