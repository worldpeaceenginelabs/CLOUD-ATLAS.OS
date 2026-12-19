<script lang="ts">
  // shared/About.svelte
  // -----------------------------------------------------------------------
  // Static "about" page, opened from App.svelte's bottom-left ⓘ button. Owns
  // its own chrome (.modal-panel + ModalHeader), same pattern Mission1.svelte,
  // SwarmGovernance.svelte and Omnipedia.svelte each use independently —
  // App.svelte just decides whether to mount it and reacts to `close`.
  // -----------------------------------------------------------------------

  import { createEventDispatcher } from 'svelte';
  import ModalHeader from './ModalHeader.svelte';
  import { shell } from './shell';

  const dispatch = createEventDispatcher();

  /** The apps have no address bar: a link is pasted here. */
  let pasted = '';

  function openLink() {
    if (!pasted.trim()) return;
    dispatch('openLink', pasted);
    pasted = '';
  }

  function close() {
    dispatch('close');
  }

  // TEMPORARY: plain new-tab open. Replace with the project's own
  // openExternal helper (import it here and delete this function) — that one
  // presumably knows how to open the system browser in the native build.
  function openExternal(url: string) {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
</script>

<div class="modal-panel">
  <ModalHeader title="About" onClose={close} />

  <!-- Only this area scrolls; the link bar below stays put. -->
  <div class="scroll">
    <div class="textbox">
      <p class="headline">What if the world was run by You and Me?</p>
      <p class="tagline">Science fiction meets the real world.</p>

      <div style="text-align:center;">
        <p>We've evolved <strong>Crowd Engineering, Crowd Governance,</strong> and <strong>Crowd Economy</strong> into a revolutionary purpose-driven <strong>Social Network Application </strong>— <strong> Free Forever.</strong></p>

        <iframe
          width="100%"
          height="480"
          src="https://www.youtube.com/embed/O6CHRdYSaH0"
          title="Cloud Atlas OS in Action – Da Nang Beach Mission"
          frameborder="0"
          allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
          allowfullscreen
        ></iframe>

        <p>
          A bold reimagining of governance—where brainstorming, group action, petitioning, and crowdfunding merge into an action-driven system. From local challenges
          to global movements, anyone can create or join missions. It's governance made accessible, participatory, and even fun—like a game where everyone plays
          to make the world better.
        </p>
        <p>
          "I used to complain about things in my city but never knew where to start. Cloud Atlas OS gave me a platform to turn frustration into collaboration. I
          launched a local mission, got support from people I never met before, and now we're organizing monthly events. My friends saw the impact and
          created their own missions too—this platform made me believe change is possible again." — Daniel R., Community Starter, Cloud Atlas OS
        </p>
        <p class="accent">Turning ideas into action just got easier.</p>
        <p class="accent">Small changes that change everything. One at a time.</p>
        <img src="butterfly.gif" width="200" height="200" alt="Butterfly" />
        <p>
          <em class="quote">“You never change things by fighting the existing reality. To change something, build a new model that makes the existing model obsolete.”</em>
          <br />
          <strong>Buckminster Fuller</strong>
        </p>
      </div>

      <br /><br />

      <div style="text-align:justify;">
        <p>
          <strong>What is Cloud Atlas OS?</strong><br /><br />

          Cloud Atlas OS is a community-owned super-app where the entire gig economy lives under one roof — ridesharing, delivery, freelance, spontaneous
          connections — with zero commissions. <strong>Free Forever<br>Keep 100% of what you earn.</strong> We'll teach you how to keep it, legally.<br /><br />

          <span class="accent">But that's just the beginning.</span><br /><br />

          Govern your world through <strong>SWARM GOVERNANCE</strong> — live brainstorming sessions, Telegram groups with hundreds of live positions in the field,
          Change.org petitions, GoFundMe crowdfunding, and real change — organized by you.<br /><br />

          Stream your impact live on <strong>MissionTV</strong> and get paid for the causes you love — launching as our first communities organize.<br /><br />

          Explore <strong>OMNIPEDIA</strong> — 7 million Wikipedia articles transformed into immersive 3D worlds on a live global map. Build apps, games, and
          experiences in seconds with the <strong>HOLODECK EDITOR</strong> — no coding required. And as the community shapes OMNIPEDIA and in turn the HOLODECK, a
          Genie 3 class worldmodel with spatial AGI emerges from it.<br /><br />

          Think owning collectively Google Maps, Wikipedia, Amazon, Airbnb, Couchsurfing, HomeExchange, Uber, BlaBlaCar, DoorDash, Too Good To Go, UpWork, Fiverr, Workaway, Spontacts, Meetup, the whole gig, meet, and
          marketplace economy, Twitch, Kickstarter, and an App & Game Store with Genie 3 class worldmodel with spatial AGI — raised by the open-source community.
          🔥
        </p>
        <p class="ps">
          P.S. In case it didn't sink in — you just became a co-owner of a Decentralized Autonomous Organization. No crypto. No CEO. No board. No headquarters.
          Just people, running it together, for themselves. Every ride, every delivery, every job, every sale on this platform? Yours. Not a CEO's. Not a
          shareholder's. Yours. Spread the word. It's your business now.
        </p>

        <div style="text-align:justify;">
          <p>
            <strong>Why?</strong><br /><br />

            Something has always felt wrong.<br /><br />

            You work hard. You do the right things. And somehow, at the end of the month, there's never quite enough. Meanwhile the platforms take their cut, the
            landlords raise the rent, the corporations write off their taxes, and the gap just keeps growing.<br /><br />

            You're not lazy. You're not failing. The game was just never designed for you to win.<br /><br />

            Buckminster Fuller saw this coming. Decades ago he asked one question — how do we make the world work for everyone? Not some people. Everyone. He
            called it the World Peace Game.<br /><br />

            Not peace as in no war. Peace as in no one left behind.<br /><br />

            Cloud Atlas is that game. Running. Right now. On your phone.<br /><br />

            It's an app where you keep 100% of what you earn. Where your phone is the server and no company sits between you and your money. Where you find the
            right people, in the right place, who care about exactly what you care about.<br /><br />

            Work, travel, organize, build, connect — all of it. Community owned. Zero commissions. No catch.<br /><br />

            And the first thing it tells you when you open it —<br /><br />

            <span class="accent">"Enter the World Peace Game"</span><br /><br />

            Because that's what this is. Not an app launch. Not a startup. A different way of doing this. For everyone. Finally.<br /><br />
          </p>
        </div>
        <br />
        <p>
          <strong
            >Our Main Directive: "Make the world work for 100% of humanity, in the shortest possible time, through spontaneous cooperation, without ecological
            offense or the disadvantage of anyone." Buckminster Fuller</strong
          ><br />
        </p>
        <p class="directive-rule">
          <strong>One Rule:</strong> If your solution does not meet this standard, iterating a better one is mandatory.
        </p>
        <br /><br />
      </div>

      <div style="text-align: center;"><strong>FOR DEVELOPERS</strong></div><br />

      <div style="text-align:justify;">
        <p>
          <strong>Don't get hung up on the tools:</strong><br />
          Pick what suits your flow. Elevate your concepts using:
        </p>
        <ul>
          <li>
            <strong>Unreal Engine 5</strong> (Uses C++ as the primary programming language, with Blueprints for visual scripting, and also supports Python for
            scripting certain tasks.)
          </li>
          <li>
            <strong>Unity 3D</strong> (Uses C# as the primary programming language, with Unity Visual Scripting (Bolt) for visual scripting.)
          </li>
          <li><strong>HTML, CSS, JS, APIs (JAMstack)</strong></li>
          <li><strong>WASM</strong> (C, C++, C#, and Rust, but for the Web)</li>
          <li><strong>WebContainers</strong> (Node.js in the browser)</li>
        </ul>
      </div>

      <br /><br />

      <div class="center"><p class="accent">Please note our one essential guideline:</p></div>

      <div style="text-align:justify;">
        <p>
          1. In our unique gathering, let's embrace our unique backgrounds and perspectives. We strive for a space where everyone feels comfortable, so please
          leave discussions of politics, religion, nationality, gender, age, and profession at the door.<br /><br />
          2. Our meeting thrives on collective participation, no one person orchestrates our time together. If someone becomes too prominent, we trust in our
          collective wisdom to guide the conversation back to balance. Remember, those who help to moderate or remind others of our guidelines are not assuming
          leadership; they are simply helping to preserve our shared space. Stepping in to guide or moderate does not make one the leader; there are no leaders
          here.<br /><br />
          3. If a member seeks help, we champion a culture where everyone pitches in to assist.<br /><br />
          4. Together, we'll create a space that's collaborative, respectful, and leaderless. Thank you for contributing to our collective journey.<br /><br />
          5. This introduction reinforces the idea that even those who help ensure the meeting runs smoothly are not taking on a leadership role, but rather
          contributing to the group's collective operation.
        </p>
      </div>
      <br /><br />
      <div style="text-align:justify;">
        <p>
          <strong>Support the Mission</strong><br /><br />
          Cloud Atlas is intentionally non-profit and free forever. One person building it, living as a digital nomad on €6,000 a year — so
          every hour goes into this, not overhead.<br /><br />
          If this resonates, consider supporting via Bitcoin. Everything above €6,000 goes directly into Cloud Atlas OS.
        </p>
      </div>

      <div class="cta">
        Community-owned. Open-source. Yours.<br />
        Redefine the way we live together.
      </div>

    </div>
  </div>

  {#if shell()}
    <form class="open-link" on:submit|preventDefault={openLink}>
      <input class="open-input" type="text" placeholder="Paste a link" bind:value={pasted} />
      <button class="open-btn" type="submit">Open</button>
    </form>
  {/if}

  <div class="utility-links">
    <a href="https://worldpeaceenginelabs.org/" rel="noopener" on:click|preventDefault={() => openExternal('https://worldpeaceenginelabs.org/')}>
      <img class="bottomicon" style="background-color: white;" src="./icons/tree-icon.gif" alt="" title="World Peace Engine Labs" height="30" width="30">
    </a>
    <a href="https://github.com/worldpeaceenginelabs/CLOUD-ATLAS.OS" rel="noopener" on:click|preventDefault={() => openExternal('https://github.com/worldpeaceenginelabs/CLOUD-ATLAS-OS')}>
      <img class="bottomicon" src="github-icon.svg" alt="" title="GitHub" height="30" width="30">
    </a>
    <a href="https://github.com/worldpeaceenginelabs/CLOUD-ATLAS.OS/discussions" rel="noopener" on:click|preventDefault={() => openExternal('https://github.com/worldpeaceenginelabs/CLOUD-ATLAS.OS/discussions')}>
      <img class="bottomicon" src="chat-icon.svg" alt="" title="Developer Chat on GitHub" height="30" width="30">
    </a>
    <a href="https://twitter.com/cloudatlasos" rel="noopener" on:click|preventDefault={() => openExternal('https://twitter.com/cloudatlasos')}>
      <img class="bottomicon" src="x-icon.svg" alt="" title="X" height="30" width="30">
    </a>
    <a href="https://www.youtube.com/@cloudatlasos" rel="noopener" on:click|preventDefault={() => openExternal('https://www.youtube.com/@cloudatlasos')}>
      <img class="bottomicon" src="youtube-icon.svg" alt="" title="Youtube" height="30" width="30">
    </a>
    <a
      href="https://bitcoinblockexplorers.com/address/bc1qwwdmn33g90y3vwutpj6r6q6kwrdqp00x2mfrzp"
      rel="noopener"
      on:click|preventDefault={() => openExternal('https://bitcoinblockexplorers.com/address/bc1qwwdmn33g90y3vwutpj6r6q6kwrdqp00x2mfrzp')}
    >
      <img class="bottomicon" src="./icons/bitcoin.png" alt="" title="Donate Bitcoin" height="30" width="30">
    </a>
  </div>
</div>

<style>
  .modal-panel {
    color: #fff;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
  }


  /* Scroll area: takes the space above the link bar */
  .scroll {
    flex: 1 1 auto;
    min-height: 0; /* needed so that a flex child can scroll at all */
    overflow-y: auto;
    overflow-x: hidden;
    overscroll-behavior: contain;
    padding: 1.25rem 1.5rem 1rem;
    scrollbar-width: thin;
    scrollbar-color: rgba(255, 215, 0, 0.35) transparent;
  }

  .scroll::-webkit-scrollbar {
    width: 6px;
  }

  .scroll::-webkit-scrollbar-thumb {
    background: rgba(255, 215, 0, 0.35);
    border-radius: 3px;
  }

  /* No padding of its own — .modal-panel provides the frame. */
  .textbox {
    line-height: 1.65;
    color: rgba(255, 255, 255, 0.85);
    font-size: 14px;
    word-wrap: break-word;
    max-width: 100%;
    box-sizing: border-box;
  }

  .headline {
    color: #ffd700;
    font-weight: 800;
    font-size: 22px;
    line-height: 1.3;
    margin: 0 0 4px;
    padding-right: 36px;
    text-shadow: 0 1px 3px rgba(0, 0, 0, 0.4);
  }

  .tagline {
    color: rgba(255, 215, 0, 0.7);
    font-size: 15px;
    font-style: italic;
    font-weight: 500;
    margin: 0 0 18px;
  }

  .accent {
    color: #ffd700;
    font-weight: 700;
    font-size: 15px;
    text-align: center;
    margin: 2px 0 14px;
  }

  .textbox .quote {
    color: #fff;
    font-style: italic;
  }

  .textbox strong {
    color: #ffd700;
    font-weight: 700;
  }

  .textbox p {
    margin: 0 0 14px;
  }

  .textbox p:last-child {
    margin-bottom: 0;
  }

  .cta {
    color: rgba(255, 255, 255, 0.95);
    font-weight: 700;
    font-size: 15px;
    text-align: center;
    margin-top: 18px;
    padding-top: 16px;
    border-top: 1px solid rgba(255, 215, 0, 0.15);
    line-height: 1.5;
  }

  /* Apps only: where a pasted link is opened */
  .open-link {
    flex: 0 0 auto;
    display: flex;
    gap: 8px;
    padding: 12px 1.5rem 0;
  }

  .open-input {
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

  .open-btn {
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

  /* Fixed icon bar at the bottom of the card – does not scroll along */
  .utility-links {
    flex: 0 0 auto;
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    align-items: center;
    gap: 18px;
    padding: 12px 1.5rem calc(12px + env(safe-area-inset-bottom, 0px));
    border-top: 1px solid rgba(255, 215, 0, 0.18);
    background: rgba(0, 0, 0, 0.22);
  }

  .utility-links a {
    display: inline-flex;
    line-height: 0;
  }

  .utility-links .bottomicon {
    display: block;
    border-radius: 8px; /* formerly via .textbox img – the bar now sits outside */
    opacity: 0.85;
    transition: opacity 0.15s, transform 0.15s;
  }

  .utility-links a:hover .bottomicon {
    opacity: 1;
    transform: translateY(-2px);
  }

  .ps {
    color: rgba(255, 255, 255, 0.6);
    font-size: 13px;
    font-style: italic;
    text-align: center;
    margin-top: 14px !important;
  }

  .directive-rule {
    font-size: 0.82rem;
    color: rgba(255, 202, 40, 0.9);
    line-height: 1.4;
    margin: 0;
  }

  .center {
    text-align: center;
  }

  .textbox ul {
    padding-left: 20px;
    margin: 8px 0;
  }

  .textbox li {
    margin-bottom: 4px;
  }

  .textbox iframe {
    border-radius: 12px;
    margin: 14px 0;
    border: 1px solid rgba(255, 215, 0, 0.15);
  }

  .textbox img {
    border-radius: 8px;
  }

  @media (max-width: 600px) {
    .headline {
      font-size: 19px;
    }

    .textbox {
      font-size: 13px;
    }
  }

  @media (max-width: 400px) {
    .headline {
      font-size: 17px;
    }

    .textbox {
      font-size: 12.5px;
      line-height: 1.55;
    }

    .tagline {
      font-size: 13px;
    }
  }
</style>
