<script lang="ts">
  // shared/Marketing.svelte
  // -----------------------------------------------------------------------
  // A small, self-contained modal: shows a shareable link for one specific
  // replaceable resource. Takes only the plain values the link is built from — no
  // Nostr, no Store access, no knowledge of LIVE/LISTING or EntityRecord.
  // Opened locally by cesium/EntityDetails.svelte (its owner-only Marketing
  // button); this component doesn't know or care who opened it or why.
  //
  // Link shape: <origin>/<domain>/<author-pubkey-hex>/<dTag> — nothing else goes into it,
  // deliberately (no model, action, title, or payload data).
  // -----------------------------------------------------------------------
  import { createEventDispatcher } from 'svelte';
  import ModalHeader from './ModalHeader.svelte';

  export let domain: string;
  export let author: string;
  export let dTag: string;
  /** Window title and button label alike: "Marketing" for the owner, "Share" for everyone else. */
  export let title: string;

  const dispatch = createEventDispatcher();

  function close() {
    dispatch('close');
  }

  function onKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape') close();
  }

  const shareUrl = `${window.location.origin}/${domain}/${author}/${dTag}`;
  const shareText = 'Check this out on Cloud Atlas OS:';
  const encodedText = encodeURIComponent(shareText);
  const encodedUrl = encodeURIComponent(shareUrl);

  const shareLinks = [
    { name: 'X', href: `https://twitter.com/intent/tweet?text=${encodedText}&url=${encodedUrl}` },
    { name: 'Facebook', href: `https://www.facebook.com/sharer/sharer.php?u=${encodedUrl}` },
    { name: 'WhatsApp', href: `https://wa.me/?text=${encodedText}%20${encodedUrl}` },
    { name: 'Telegram', href: `https://t.me/share/url?url=${encodedUrl}&text=${encodedText}` },
    { name: 'LinkedIn', href: `https://www.linkedin.com/sharing/share-offsite/?url=${encodedUrl}` },
    { name: 'Reddit', href: `https://reddit.com/submit?title=${encodedText}&url=${encodedUrl}` },
    { name: 'Weibo', href: `https://service.weibo.com/share/share.php?url=${encodedUrl}&title=${encodedText}` },
    { name: 'QQ', href: `https://connect.qq.com/widget/shareqq/index.html?url=${encodedUrl}&title=${encodedText}&summary=${encodedText}` },
    { name: 'Line', href: `https://social-plugins.line.me/lineit/share?url=${encodedUrl}` },
    { name: 'VK', href: `https://vk.com/share.php?url=${encodedUrl}&title=${encodedText}&comment=${encodedText}` },
  ];

  let copied = false;

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(shareUrl);
      copied = true;
      setTimeout(() => (copied = false), 2000);
    } catch {
      copied = false;
    }
  }
</script>

<svelte:window on:keydown={onKeydown} />

<div class="backdrop" on:click={close} />
<div class="modal-panel" role="dialog" aria-modal="true">
  <ModalHeader {title} onClose={close} />

  <div class="scroll">
    <p class="lead">Share this listing with a direct link:</p>

    <div class="link-row">
      <input class="link-input" type="text" readonly value={shareUrl} on:click={(e) => e.currentTarget.select()} />
      <button class="copy-btn" on:click={copyLink}>{copied ? 'Copied!' : 'Copy'}</button>
    </div>

    <div class="share-row">
      {#each shareLinks as { name, href }}
        <a class="share-btn" {href} target="_blank" rel="noopener noreferrer">{name}</a>
      {/each}
    </div>
  </div>
</div>

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    z-index: 50;
    background: rgba(0, 0, 0, 0.35);
  }

  /* Position and glass come from the global .modal-panel; this one is centred. */
  .modal-panel {
    left: 50%;
    transform: translate(-50%, -50%);
    z-index: 51;
    width: min(380px, var(--modal-max-width));
    color: #fff;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
  }

  /* Only this area scrolls — the ModalHeader (child of .modal-panel) stays put. */
  .scroll {
    flex: 1 1 auto;
    min-height: 0; /* required, otherwise a flex child cannot scroll */
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 14px;
  }

  .lead {
    margin: 0 0 10px;
    text-align: center;
    font-size: 14px;
    color: #dcdcdc;
  }

  .link-row {
    display: flex;
    gap: 8px;
    margin-bottom: 8px;
  }

  .link-input {
    flex: 1;
    min-width: 0;
    box-sizing: border-box;
    min-height: 44px;
    background: rgba(255, 255, 255, 0.1);
    border: none;
    border-radius: 16px;
    padding: 10px 14px;
    color: #fff;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  }

  .copy-btn {
    flex-shrink: 0;
    background: linear-gradient(90deg, #335bf4, #2ae9c9);
    border: none;
    color: #06080c;
    font-weight: 600;
    padding: 0 18px;
    border-radius: 16px;
    cursor: pointer;
    font-size: 16px;
  }
  .copy-btn:hover,
  .copy-btn:focus-visible {
    filter: brightness(1.08);
  }

  .share-row {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 8px;
  }

  /* One left over takes the whole row. */
  .share-row > :last-child:nth-child(3n + 1) {
    grid-column: 1 / -1;
  }

  .share-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 44px;
    border-radius: 16px;
    background: rgba(255, 255, 255, 0.1);
    color: #fff;
    font-size: 14px;
    font-weight: 600;
    text-decoration: none;
    cursor: pointer;
  }
  .share-btn:hover,
  .share-btn:focus-visible {
    background: rgba(255, 255, 255, 0.16);
  }
</style>
