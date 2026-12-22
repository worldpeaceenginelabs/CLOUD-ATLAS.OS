<script lang="ts">
  // hexmenu/OperatorAgreement.svelte
  // -----------------------------------------------------------------------
  // One-time operator agreement, shown the first time the person clicks a
  // gated hex (LIVE / LISTINGS). Owns its own chrome (.modal-panel + ModalHeader);
  // shown by OverlayLayer.svelte while the menu's window is 'operatorAgreement'.
  //   accept — checkbox ticked and the accept button pressed: remembered on
  //            the device, and the hex that was held opens (acceptOperatorAgreement)
  //   close  — dismissed via the header's close button (= not accepted)
  // -----------------------------------------------------------------------

  import ModalHeader from '../shared/ModalHeader.svelte';
  import { closeMenuWindow } from '../orchestrator/appStore';
  import { acceptOperatorAgreement } from '../orchestrator/deviceStore';

  let checked = false;

  function handleAccept() {
    if (!checked) return;
    acceptOperatorAgreement();
  }
</script>

<div class="modal-panel half">
  <ModalHeader title="Operator Agreement" onClose={closeMenuWindow} />

  <div class="scroll">
    <main>
      <div class="textbox">
        <p class="top-line">By checking this box, you confirm that you have read and agree to the following:</p>

        <div class="content">
          <p>You are stepping into full ownership of your digital presence. Cloud Atlas OS has no central operator — you are the operator. That means real freedom, and real responsibility: nobody moderates for you. You decide what you see and who you deal with, and you can block single posts or whole publishers on your own device.</p>
          <p>Cloud Atlas OS is open-source software that runs on your own device. There is no company that runs it, no account and no customer relationship behind it. cloudatlasos.org is one copy of the software, offered as a convenience and as a safe place to get the original code. The same software can be run by anyone, from anywhere, independent of its author. It can keep running even if its author is gone.</p>
          <p>You agree to:</p>
          <ul>
            <li>Operate your instance in compliance with the laws of every country in which you use Cloud Atlas OS — including its tools, missions, matching, and listings.</li>
            <li>Accept full personal liability for your actions and any content you publish.</li>
            <li>Act with the awareness that freedom without accountability is not freedom — it's chaos.</li>
            <li>Be old enough to enter this agreement under the laws where you live.</li>
          </ul>
          <p>You understand that:</p>
          <ul>
            <li>Cloud Atlas OS is a matching tool, nothing more. Its authors are users like everyone else: no administrator, no servers that handle your data, no special access. They cannot see you, your data or what you do, and have no control over what people do with it.</li>
            <li>Cloud Atlas OS is provided "as is," without warranties of any kind. The authors and contributors are not liable for what you or others do with it.</li>
            <li><strong>You are not invisible.</strong> Your exact position and vehicle details are encrypted and readable only by the person you are matched with. Requests, offers and listings are public. Services you connect to, such as relays, map providers and the host of the app, can see your connection. Internet infrastructure, including your own ISP, remains subject to lawful authority. Unlawful activity can and will be traceable.</li>
          </ul>
          <div class="scope">
            <p><strong>LIVE.</strong> Cloud Atlas OS helps two people find each other for a ride or delivery they agree on between themselves. It ends when the handover is confirmed. Price, safety, vehicle, licences, insurance and taxes are agreed and carried by the two of you.</p>
            <p><strong>LISTINGS.</strong> Listings are published by people, not by Cloud Atlas OS. It does not check, rate or guarantee any listing and is not a party to what follows. Price, quality, legality, delivery and payment are agreed and carried by the people involved.</p>
            <p>In both cases, Cloud Atlas OS does not set prices, handle payments, assign or employ anyone, or take part in the service.</p>
          </div>
          <p class="accent">In short: Same rules as any device you own. Decentralized does not mean lawless.<br>With great power, comes great responsibility.</p>
        </div>

        <div class="bottom">
          <label class="checkbox-label">
            <input type="checkbox" bind:checked />
            <span>I have read and agree to the above.</span>
          </label>
          <button
            class="accept-btn"
            disabled={!checked}
            on:click={handleAccept}
          >Enter as Operator – I accept full responsibility</button>
        </div>
      </div>
    </main>
  </div>
</div>

<style>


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

  .scroll::-webkit-scrollbar {
    width: 6px;
  }

  .scroll::-webkit-scrollbar-thumb {
    background: rgba(255, 255, 255, 0.28);
    border-radius: 3px;
  }

  main {
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Roboto', 'Oxygen',
    'Ubuntu', 'Cantarell', 'Fira Sans', 'Droid Sans', 'Helvetica Neue', sans-serif;
    -webkit-font-smoothing: antialiased;
    -moz-osx-font-smoothing: grayscale;
    color: white;
    padding: 0%;
    margin: 0%;
    text-decoration: none;
  }

  /* No padding of its own anymore — .modal-panel provides the frame. */
  .textbox {
    line-height: 1.65;
    color: rgba(255, 255, 255, 0.85);
    font-size: 14px;
    word-wrap: break-word;
    max-width: 100%;
    box-sizing: border-box;
  }

  .top-line {
    color: #ffd700;
    font-weight: 700;
    font-size: 15px;
    margin: 0 0 14px;
  }

  .content {
    margin-bottom: 20px;
    text-align: left;
  }

  .textbox p {
    margin: 0 0 14px;
  }

  .textbox ul {
    padding-left: 20px;
    margin: 8px 0 14px;
  }

  .textbox li {
    margin-bottom: 4px;
  }

  /* LIVE and LISTINGS together in one framed box. */
  .scope {
    margin: 0 0 14px;
    padding: 10px 12px;
    border-radius: 12px;
    background: rgba(255, 255, 255, 0.08);
    border: 1px solid rgba(255, 255, 255, 0.3);
  }

  .textbox .scope p {
    margin: 0 0 10px;
  }

  .textbox .scope p:last-child {
    margin: 0;
  }

  .accent {
    color: #ffd700;
    font-weight: 700;
    font-size: 15px;
    text-align: center;
    margin: 2px 0 14px;
  }

  .bottom {
    margin-top: 8px;
  }

  .checkbox-label {
    display: flex;
    align-items: center;
    gap: 10px;
    min-height: 44px;
    box-sizing: border-box;
    padding: 8px 14px;
    border-radius: 16px;
    background: rgba(255, 255, 255, 0.1);
    cursor: pointer;
    margin-bottom: 8px;
    color: rgba(255, 255, 255, 0.9);
    font-size: 14px;
  }

  .checkbox-label input {
    width: 20px;
    height: 20px;
    margin: 0;
    flex-shrink: 0;
    accent-color: #2ae9c9;
  }

  .accept-btn {
    display: block;
    width: 100%;
    min-height: 48px;
    padding: 10px 14px;
    font-size: 16px;
    font-weight: 600;
    color: #06080c;
    background: linear-gradient(90deg, #335bf4, #2ae9c9);
    border: none;
    border-radius: 16px;
    cursor: pointer;
    transition: opacity 0.2s;
  }

  .accept-btn:hover:not(:disabled) {
    filter: brightness(1.08);
  }

  .accept-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  @media (max-width: 600px) {
    .textbox {
      font-size: 13px;
    }

    .top-line {
      font-size: 14px;
    }
  }

  @media (max-width: 400px) {
    .textbox {
      font-size: 12.5px;
      line-height: 1.55;
    }
  }
</style>
