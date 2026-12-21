<script lang="ts">
  // Mission 1: share, three days, unlock Mission 2. Shown by OverlayLayer.svelte while the menu's window is
  // 'mission1'. Dumb: it reads and writes the Store (the share window is asked for with openMarketing, a share
  // comes back with takeShare), and the device remembers the progress.
  import { onMount, onDestroy } from 'svelte';
  import ModalHeader from '../shared/ModalHeader.svelte';
  import { MISSION1_STEPS } from '../onboarding/missionSteps';
  import { getNow } from '../orchestrator/TimeSync';
  import { isSet, recall, remember } from '../orchestrator/deviceStore';
  import { appStore, openTour, closeTour, openMarketing, takeShare, closeMenuWindow } from '../orchestrator/appStore';

  const shareText = 'I keep 100% of what I earn. Do you? #cloudatlasos #keep100 #antimiddlemen';
  const shareUrl = 'https://cloudatlasos.org';

  const DAY = 24 * 60 * 60 * 1000;

  const missionTitleMain = 'First Global Mission';
  const missionTitleSub = 'Operator Expansion';

  let stars = 0;
  let lastShareAt = 0;
  let countdownLabel = '';

  /** The validated time in ms, or null if there is none: asked from TimeSync each time. */
  async function nowMs(): Promise<number | null> {
    const secs = await getNow();
    return secs === null ? null : secs * 1000;
  }

  /** A day has passed since the last share, as of the last tick. */
  let cooldownOver = false;

  // Without a validated time the cooldown cannot be judged: it counts as running, so no star is given.
  $: countdownActive = stars > 0 && stars < 3 && !cooldownOver;

  $: missionStatsText = (() => {
    if (stars >= 3) {
      return 'Mission complete: you shared on 3 different days.';
    }

    if (countdownActive) {
      return `Next star available in ${countdownLabel}. ${3 - stars} star${3 - stars === 1 ? '' : 's'} left.`;
    }

    if (stars === 0) {
      return 'Share in any way to earn your first star.';
    }

    return `Next star is ready. ${3 - stars} star${3 - stars === 1 ? '' : 's'} left.`;
  })();

  onMount(() => {
    const saved = recall('mission1');

    if (saved) {
      stars = Math.min(3, Math.max(0, Number(saved.stars) || 0));
      lastShareAt = Number(saved.lastShareAt) || 0;
    }

    void updateCountdown();

    const interval = setInterval(updateCountdown, 1000);
    const tourId = setTimeout(startTourIfFirstTime, TOUR_DELAY_MS);

    return () => {
      clearInterval(interval);
      clearTimeout(tourId);
    };
  });

  // First-time spotlight tour (onboarding/missionSteps.ts): shown the first
  // time this panel is opened on this device, remembered as a flag
  // (deviceStore.ts). The short delay lets the
  // person see the panel before the screen dims.
  const TOUR_DELAY_MS = 350;

  function startTourIfFirstTime() {
    // Already finished Mission 1 (e.g. earned the stars before this tour
    // existed) — nothing left to explain.
    if (stars >= 3) return;
    if (!isSet('tourMission1')) openTour({ steps: MISSION1_STEPS, align: 'center', flag: 'tourMission1' });
  }

  // A tour that is still up when the panel goes goes with it.
  onDestroy(() => closeTour(MISSION1_STEPS));

  function saveState() {
    remember('mission1', { stars, lastShareAt });
  }

  async function updateCountdown() {
    if (stars === 0 || stars >= 3) {
      countdownLabel = '';
      return;
    }

    const current = await nowMs();

    if (current === null) {
      cooldownOver = false;
      countdownLabel = '';
      return;
    }

    const remaining = DAY - (current - lastShareAt);
    cooldownOver = remaining <= 0;

    if (cooldownOver) {
      countdownLabel = '';
      return;
    }

    const totalSeconds = Math.ceil(remaining / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;

    countdownLabel =
      `${String(hours).padStart(2, '0')}:` +
      `${String(minutes).padStart(2, '0')}:` +
      `${String(seconds).padStart(2, '0')}`;
  }

  async function earnStar() {
    if (stars >= 3) return;

    // A day is judged by the validated time, asked fresh for each share.
    const now = await nowMs();
    if (now === null || stars >= 3) return;
    if (stars > 0 && now - lastShareAt < DAY) return;

    stars += 1;
    lastShareAt = now;

    saveState();
    cooldownOver = false;
    void updateCountdown();

    // Mission 2 opens once this one is done.
    if (stars === 3) remember('missionsUnlocked', true);
  }

  /** "Share": the share window, with the text and the address of the app. A share in it earns the star. */
  function share() {
    openMarketing({ title: 'Share', text: shareText, url: shareUrl, tag: 'mission1' });
  }

  $: if ($appStore.shared === 'mission1' && takeShare('mission1')) void earnStar();

  const close = closeMenuWindow;
</script>

<div class="modal-panel">
  <ModalHeader title={missionTitleMain} onClose={close} />

  <div class="mission-frame">
    <div class="mission-content">

      <h3>{missionTitleSub}</h3>

      <p class="mission-share-label">SHARE ON 3 DAYS<br>UNLOCK MISSION 2</p>

      <div class="mission-card">
        <div class="mission-stars" data-onboarding="m1-stars">
          {#each [1, 2, 3] as level}
            <span class="mission-star" class:filled={stars >= level}>★</span>
          {/each}
        </div>

        <p class="mission-stats">{missionStatsText}</p>

        <p class="mission-card-quote animated-gradient" data-onboarding="m1-message">
          {shareText} {shareUrl}
        </p>

        <button type="button" class="mission-share-btn" data-onboarding="m1-share" on:click={share}>Share</button>
      </div>

      <div class="mission-bottom">
        <div class="mission-box">
          <p class="animated-gradient">
            <span class="mission-bottom-heading">What to do?</span>
            Share Cloud Atlas OS on your social networks right now. We've cloned every major gig platform — rides, delivery, freelance, helpouts, meetups, volunteering — with zero commission
            and zero fees.<br>
            <span class="mission-bottom-heading">Free Forever</span>
          </p>
        </div>

        <div class="mission-box">
          <p class="animated-gradient">
            <span class="mission-bottom-heading">What is the goal?</span>
            Every person who joins could be your next customer, passenger, colleague, helping hand or friend. And nobody takes a cut. Ever.
          </p>
        </div>

        <div class="mission-box">
          <p class="animated-gradient">
            <span class="mission-bottom-heading">How do we see we won?</span>
            The Revolution Will Not Be Televised <span class="mission-emoji">😂✊</span> A global live user count is coming soon. Watch it grow. That's your impact.
          </p>
        </div>
      </div>

    </div>
  </div>
</div>

<style>
  .modal-panel {
    color: #fff;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
  }


  .mission-share-btn {
    display: block;
    width: 100%;
    min-height: 44px;
    border: none;
    border-radius: 16px;
    background: linear-gradient(90deg, #335bf4, #2ae9c9);
    color: #06080c;
    font-family: inherit;
    font-size: 16px;
    font-weight: 600;
    cursor: pointer;
  }
  .mission-share-btn:hover,
  .mission-share-btn:focus-visible {
    filter: brightness(1.08);
  }

  /* .mission-frame is the scroll area. Only this scrolls — the ModalHeader (child of .modal-panel) stays put. */
  .mission-frame {
    flex: 1 1 auto;
    width: 100%;
    box-sizing: border-box;
    min-height: 0; /* required, otherwise a flex child cannot scroll */
    overflow-y: auto;
    overflow-x: hidden;
    overscroll-behavior: contain;
    padding: 1.25rem 1.5rem 1.5rem;
    scrollbar-width: thin;
    scrollbar-color: rgba(255, 255, 255, 0.28) transparent;
  }

  .mission-frame::-webkit-scrollbar {
    width: 6px;
  }

  .mission-frame::-webkit-scrollbar-thumb {
    background: rgba(255, 255, 255, 0.28);
    border-radius: 3px;
  }

  .mission-content {
    width: 100%;
    box-sizing: border-box;
  }

  h3 {
    margin: 0;
    text-align: center;
  }

  .mission-card {
    background: var(--glass-bg-inset);
    backdrop-filter: var(--glass-blur);
    -webkit-backdrop-filter: var(--glass-blur);
    border-radius: 12px;
    border: 1px solid #ffd700;
    padding: 20px 12px;
    font-size: 15px;
    line-height: 1.5;
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    width: 100%;
    max-width: 100%;
    box-sizing: border-box;
  }

  .mission-card-quote {
    margin: 0;
    text-align: center;
  }

  .mission-stats {
    margin: 0 0 0.5rem;
    font-size: 0.8rem;
    font-weight: 600;
    color: rgba(255, 255, 255, 0.8);
    text-align: center;
  }

  .mission-share-label {
    text-align: center;
    color: #ffd700;
    font-weight: 800;
    font-size: clamp(1.3rem, 4.5vmin, 2rem);
    letter-spacing: 0.12em;
    text-transform: uppercase;
    margin: 0.5rem 0 0.25rem;
  }

  .mission-stars {
    display: flex;
    justify-content: center;
    gap: 0.35rem;
    margin-bottom: 0.1rem;
  }

  .mission-star {
    font-size: 2rem;
    color: rgba(255, 255, 255, 0.2);
    transition: color 0.2s ease, transform 0.15s ease;
  }

  .mission-star.filled {
    color: #ffd700;
    transform: scale(1.05);
  }

  .mission-bottom {
    font-size: clamp(0.95rem, 4vw, 25px);
    line-height: 1.5;
    width: 100%;
    margin: 0;
  }

  .mission-box {
    margin-top: 10px;
    padding: 12px 14px;
    border-radius: 16px;
    background: rgba(255, 255, 255, 0.1);
  }

  .mission-box p {
    margin: 0;
  }

  .mission-bottom-heading {
    color: #ffd700;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    margin-right: 0.25rem;
    -webkit-text-fill-color: #ffd700;
    background: none;
  }

  .mission-emoji {
    -webkit-text-fill-color: initial;
    background: none;
  }

  .animated-gradient {
    background: linear-gradient(-45deg, #ee7752, #e73c7e, #23a6d5, #23d5ab);
    background-size: 400% 400%;
    animation: gradientBG 5s ease infinite;
    background-clip: text;
    -webkit-background-clip: text;
    -webkit-text-fill-color: transparent;
  }

  @keyframes gradientBG {
    0% { background-position: 0% 50%; }
    50% { background-position: 100% 50%; }
    100% { background-position: 0% 50%; }
  }
</style>
