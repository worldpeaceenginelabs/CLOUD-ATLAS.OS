<script lang="ts">
  // shared/Marketing.svelte
  // -----------------------------------------------------------------------
  // The share buttons of the app: one link per network plus "Copy to Share".
  // Takes only plain values — no Nostr, no Store access, no knowledge of
  // LIVE/LISTING or EntityRecord — and doesn't know who opened it or why.
  // Two ways of showing it:
  //   - as its own window for one post (shown by OverlayLayer.svelte, asked for with openMarketing)
  //   - embedded, buttons only, inside another panel (missions/Mission1.svelte)
  // Every share is reported with a "share" event.
  //
  // Link shape: <origin>/<domain>/<author-pubkey-hex>/<dTag> — nothing else goes into it,
  // deliberately (no model, action, title, or payload data).
  // -----------------------------------------------------------------------
  import { createEventDispatcher } from 'svelte';
  import ModalHeader from './ModalHeader.svelte';
  import { shell } from './shell';

  export let domain = '';
  export let author = '';
  export let dTag = '';
  /** Window title and button label alike: "Marketing" for the owner, "Share" for everyone else. */
  export let title = '';
  /** Buttons only: no window, no lead line, no link row. */
  export let embedded = false;
  /** The message that goes out in front of the link. */
  export let text = 'Check this out on Cloud Atlas OS:';
  /** The address to share; by default the post's own link. */
  export let url = '';

  const dispatch = createEventDispatcher();

  function close() {
    dispatch('close');
  }

  function onKeydown(e: KeyboardEvent) {
    if (!embedded && e.key === 'Escape') close();
  }

  // Always the real domain, whichever copy of the app the link is shared from.
  const shareUrl = url || `https://cloudatlasos.org/${domain}/${author}/${dTag}`;
  // In the apps also the link without the domain: they open it from the "Paste a link" field if the domain is gone.
  const appLink = `${domain}/${author}/${dTag}`;
  const encodedText = encodeURIComponent(text);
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
    { name: 'Line', href: `https://social-plugins.line.me/lineit/share?url=${encodedUrl}&text=${encodedText}` },
    { name: 'VK', href: `https://vk.com/share.php?url=${encodedUrl}&title=${encodedText}&comment=${encodedText}` },
  ];

  let linkCopied = false;
  let appLinkCopied = false;
  let textCopied = false;

  async function copy(value: string): Promise<boolean> {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      return false;
    }
  }

  async function copyLink() {
    if (!(await copy(shareUrl))) return;
    linkCopied = true;
    setTimeout(() => (linkCopied = false), 2000);
  }

  async function copyAppLink() {
    if (!(await copy(appLink))) return;
    appLinkCopied = true;
    setTimeout(() => (appLinkCopied = false), 2000);
  }

  /** For the networks that take no text: the whole message, to paste by hand. */
  async function copyToShare() {
    if (!(await copy(`${text} ${shareUrl}`))) return;
    textCopied = true;
    dispatch('share');
    setTimeout(() => (textCopied = false), 2000);
  }
</script>

<svelte:window on:keydown={onKeydown} />

{#if !embedded}
  <div class="backdrop" on:click={close} />
{/if}
<div class:modal-panel={!embedded} role={embedded ? undefined : 'dialog'} aria-modal={embedded ? undefined : true}>
  {#if !embedded}
    <ModalHeader {title} onClose={close} />
  {/if}

  <div class:scroll={!embedded}>
    {#if !embedded}
      <p class="lead">Share this listing with a direct link:</p>

      <div class="link-row">
        <input class="link-input" type="text" readonly value={shareUrl} on:click={(e) => e.currentTarget.select()} />
        <button class="copy-btn" on:click={copyLink}>{linkCopied ? 'Copied!' : 'Copy'}</button>
      </div>

      {#if shell() && !url}
        <div class="link-row">
          <input class="link-input" type="text" readonly value={appLink} on:click={(e) => e.currentTarget.select()} />
          <button class="copy-btn" on:click={copyAppLink}>{appLinkCopied ? 'Copied!' : 'Copy'}</button>
        </div>
      {/if}
    {/if}

    <div class="share-row">
      {#each shareLinks as { name, href }}
        <a class="share-btn" {href} target="_blank" rel="noopener noreferrer" on:click={() => dispatch('share')}>{name}</a>
      {/each}
      <button type="button" class="share-btn text-btn" on:click={copyToShare}>
        {textCopied ? 'Copied!' : 'Copy to Share'}
      </button>
    </div>

    <p class="hint">LinkedIn and Facebook only receive the link. Use Copy to Share instead.</p>
  </div>
</div>

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    z-index: 23; /* above the details (20/22), the tooltip (21) */
    background: rgba(0, 0, 0, 0.35);
  }

  /* Position and glass come from the global .modal-panel; this one is centred. */
  .modal-panel {
    left: 50%;
    transform: translate(-50%, -50%);
    z-index: 24;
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

  .text-btn {
    grid-column: span 2;
    border: none;
    font-family: inherit;
  }

  .hint {
    margin: 10px 0 0;
    font-size: 12px;
    text-align: center;
    color: #dcdcdc;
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
