<script lang="ts">
  import { onMount, onDestroy, tick } from 'svelte';
  import { tweened } from 'svelte/motion';
  import { cubicOut } from 'svelte/easing';
  import { fly } from 'svelte/transition';
  import { ONBOARDING_LABELS } from './steps';
  import { strings } from '../strings';
  import type { OnboardingStep, TourView } from './steps';
  import { appStore, setTourMenu } from '../orchestrator/appStore';
  import { finishTour } from '../orchestrator/deviceStore';

  // Spotlight tour. Shown by OverlayLayer.svelte while `$appStore.tour` is set,
  // and played from it: the steps, the alignment and the flag the device
  // remembers come with the tour. Two kinds open one: the first-run tour of
  // the app (App.svelte; steps.ts), which also says which view of the menu
  // each step needs (setTourMenu), and a window's first-time tour (Mission 1,
  // Mission 2, EntityDetails' Marketing / Share, ...).
  // This component owns its whole chrome and ends the tour itself
  // (finishTour; `completed` is true when the person clicked through or
  // skipped, false when there was nothing to show — that is not counted as
  // "seen"). What each step says lives in the steps files — nothing here is
  // content.
  //
  // How the spotlight works, in one paragraph: a full-screen dark + blur
  // layer is clipped with an even-odd path (screen rectangle minus the
  // target's outline), so the target underneath shows through *sharp*
  // while everything else is blurred. clip-path also removes the hole from
  // hit-testing, so a separate transparent shield sits on top and swallows
  // every click — the person can't accidentally trigger LIVE/OFFER
  // (operator agreement!) or Delete mid-tour.
  //
  // Where the target is: we just measure a DOM element, so the target
  // components need no changes beyond a tag and don't know this exists.
  //   - HexMenu tags every node `<g data-node-id=…>` (its own drag logic
  //     relies on that) → spotlighted as a hexagon.
  //   - anything else opts in with `data-onboarding="<id>"` → spotlighted
  //     as a rounded rectangle.
  //
  // The overlay is moved to document.body (`portal`): the windows live inside
  // .workspace, whose stacking context would otherwise keep the overlay
  // underneath the corner buttons and the hex menu.

  // Which tour to play, read once: the component is there while a tour is.
  const tour = appStore.get().tour!;
  const steps: OnboardingStep[] = tour.steps;

  /**
   * Text alignment inside the card. Set explicitly on purpose: the overlay
   * lives in <body> (see `portal`), so it inherits nothing from whatever
   * container it was opened from. The first-run tour is centered;
   * EntityDetails wants "left" to match its left-aligned panel.
   */
  const align: 'center' | 'left' = tour.align;

  const SPOT_PADDING = 1;    // px outside a hex; more would show slices of its neighbours
  const RECT_PADDING = 2;    // ... and outside a rectangular target
  const RECT_FALLBACK_RADIUS = 10; // for a target without rounded corners of its own
  const CARD_MAX_W = 380;
  const CARD_MAX_W_WIDE = 520;     // in landscape there is room for a roomier card
  const CARD_MAX_W_WELCOME = 460; // welcome cards are read, not glanced at
  const CARD_MAX_W_FULLSCREEN = 640; // prologue: wide, type-driven, no card chrome
  // .onb itself fades in over 0.35s (see CSS) — start the cascade only once
  // that's done, or the first lines play out half-invisible underneath it.
  const INTRO_START_DELAY = 380;
  const INTRO_LINE_GAP = 2000; // each stat lands, sits, then the next begins
  const CARD_GAP = 18;       // target → card
  const EDGE = 16;           // card → screen edge
  const CARD_MIN_H = 230;    // shrunk to make room for its target, a card stays readable

  const reduceMotion =
    typeof window !== 'undefined' &&
    !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

  let rootEl: HTMLDivElement;
  let cardEl: HTMLDivElement;
  let nextBtn: HTMLButtonElement;

  /** Move the node to <body> so no ancestor's stacking context can cover it. */
  function portal(node: HTMLElement) {
    document.body.appendChild(node);
    return { destroy() { node.remove(); } };
  }

  // The steps that can actually be shown (targets present) — filled in onMount.
  let list: OnboardingStep[] = steps;
  let index = 0;
  let ready = false;

  $: step = list[index];
  $: isWelcome = !!step && !step.target && !step.views;
  $: isFullscreen = isWelcome && !!step.fullscreen;
  $: introLines = isFullscreen ? step.text.split('\n\n') : [];
  $: isFirst = index === 0;
  $: isLast = index === list.length - 1;

  // ─── MEASURING ───
  // All coordinates are relative to this component's own root (not the
  // viewport), so safe-area offsets etc. never matter.
  let W = 0;
  let H = 0;
  // Left and right edge of the app's frame: the edges every window keeps to.
  let frameLeft = 0;
  let frameRight = 0;
  let shape: 'hex' | 'rect' = 'hex';
  let pointy = true; // hex orientation, read from the measured box

  const targetsOf = (v: TourView): string[] => (v.target ? [v.target].flat() : []);
  const viewsOf = (s: OnboardingStep): TourView[] => s.views ?? [s];
  const VIEW_TIME = 3000;    // ms each view of a step is up
  // The tween needs the same number of spots in every step; unused ones have no size.
  const SLOTS = Math.max(1, ...steps.flatMap(viewsOf).map((v) => targetsOf(v).length));

  type Spot = { cx: number; cy: number; w: number; h: number; rad: number };
  let target: Spot = { cx: 0, cy: 0, w: 0, h: 0, rad: 0 }; // box around all spots (drives card placement)

  // Live spotlight. Tweened so hole, ring and card glide from target to
  // target in sync — a CSS transition can't do that for a clip-path on
  // every browser.
  const spots = tweened<Spot[]>(
    Array.from({ length: SLOTS }, () => ({ cx: 0, cy: 0, w: 0, h: 0, rad: 0 })),
    { duration: reduceMotion ? 0 : 380, easing: cubicOut }
  );

  /** Where the panels around a target stood before the tour scrolled them. */
  const scrolledFrom = new Map<Element, number>();

  function scrollToTarget(el: Element) {
    for (let panel = el.parentElement; panel; panel = panel.parentElement) {
      if (!scrolledFrom.has(panel)) scrolledFrom.set(panel, panel.scrollTop);
    }
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  function findNode(id: string): Element | null {
    const v = CSS.escape(id);
    return document.querySelector(`[data-node-id="${v}"], [data-onboarding="${v}"]`);
  }

  type Box = { left: number; top: number; right: number; bottom: number };

  // Left edge of the card in landscape: just right of the BBQ hex (always on screen) plus
  // half a hex, i.e. the right edge of the widest row of hexes. Every step starts its card
  // there, so the card does not jump sideways. Scales with the hex size.
  let railX = 0;
  function measureRail() {
    const bbq = findNode('bbq')?.getBoundingClientRect();
    if (!bbq) return;
    railX = bbq.right - rootEl.getBoundingClientRect().left + bbq.width / 2 + CARD_GAP;
  }

  /** The spots for one view and the box around them; null if there is nothing to point at. */
  function measure(view: TourView): { spots: Spot[]; box: Box } | null {
    const root = rootEl.getBoundingClientRect();
    W = root.width;
    H = root.height;
    const frame = document.querySelector('.app-container')!.getBoundingClientRect();
    frameLeft = frame.left - root.left;
    frameRight = frame.right - root.left;

    const found = targetsOf(view).map(findNode).filter((el): el is Element => !!el);
    if (!found.length) return null;

    const isHex = found[0].hasAttribute('data-node-id');
    // A target inside a scrolling panel (EntityDetails' .scroll) may sit
    // below the fold. The shield keeps the person from scrolling during
    // the tour, so bring it into view here (no-op when already visible); the
    // panel goes back to where it stood when the tour ends.
    if (!isHex) scrollToTarget(found[0]);

    const boxes = found.map((el) => {
      const b = el.getBoundingClientRect();
      return {
        cx: b.left - root.left + b.width / 2,
        cy: b.top - root.top + b.height / 2,
        w: b.width,
        h: b.height,
        rad: parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0, // the target's own corner radius
      };
    });

    // Neighbouring highlights must not overlap: the even-odd clip would darken the overlap again.
    let nearest = Infinity;
    boxes.forEach((a, i) => boxes.slice(i + 1).forEach((b) => {
      nearest = Math.min(nearest, Math.hypot(a.cx - b.cx, a.cy - b.cy));
    }));

    shape = isHex ? 'hex' : 'rect';
    const lit: Spot[] = boxes.map(({ cx, cy, w, h, rad }) => {
      if (!isHex) return { cx, cy, w: w + 2 * RECT_PADDING, h: h + 2 * RECT_PADDING, rad: (rad || RECT_FALLBACK_RADIUS) + RECT_PADDING };
      // Regular hexagon: pointy-top is taller than wide (h = 2R), flat-top
      // wider than tall (w = 2R). Reading it from the box means this doesn't
      // depend on how geometry.ts's hexPath() happens to be oriented.
      pointy = w < h;
      const R = Math.min((pointy ? h : w) / 2 + SPOT_PADDING, nearest / Math.sqrt(3));
      const S = Math.sqrt(3) * R;
      return { cx, cy, w: pointy ? S : 2 * R, h: pointy ? 2 * R : S, rad: 0 };
    });

    return {
      spots: lit,
      box: {
        left: Math.min(...lit.map((s) => s.cx - s.w / 2)),
        top: Math.min(...lit.map((s) => s.cy - s.h / 2)),
        right: Math.max(...lit.map((s) => s.cx + s.w / 2)),
        bottom: Math.max(...lit.map((s) => s.cy + s.h / 2)),
      },
    };
  }

  function light(next: Spot[], instant: boolean) {
    const unused = { cx: target.cx, cy: target.cy, w: 0, h: 0, rad: 0 };
    spots.set(
      Array.from({ length: SLOTS }, (_, i) => next[i] ?? unused),
      instant || !ready ? { duration: 0 } : undefined
    );
  }

  let viewTimer: ReturnType<typeof setInterval> | undefined;
  let run = 0; // a newer show() makes an older one stop

  // Whenever the step changes: let the parent open the menu for each view,
  // measure them all before anything is painted, then take turns. The card is
  // placed around all of them, so it does not move when the view changes.
  async function show(shown: OnboardingStep, instant = false) {
    if (!rootEl) return; // the tour is closed
    const mine = ++run;
    clearInterval(viewTimer);
    const views = viewsOf(shown);
    const open = async (view: TourView) => {
      setTourMenu(view);
      await tick();
      return mine === run;
    };

    const measured: ReturnType<typeof measure>[] = [];
    for (const view of views) {
      if (!(await open(view))) return;
      measured.push(measure(view));
    }
    if (views.length > 1 && !(await open(views[0]))) return;
    measureRail();

    // Welcome card: no target. The spotlight collapses to a zero-size point
    // in the screen center (the hole closes, the ring disappears), and the
    // next spotlight step opens it again from there — one tween handles both.
    const boxes = measured.flatMap((m) => (m ? [m.box] : []));
    if (!boxes.length) {
      if (targetsOf(views[0]).length) return;
      target = { cx: W / 2, cy: H / 2, w: 0, h: 0, rad: 0 };
      light([], instant);
      return;
    }

    const left = Math.min(...boxes.map((b) => b.left));
    const top = Math.min(...boxes.map((b) => b.top));
    const right = Math.max(...boxes.map((b) => b.right));
    const bottom = Math.max(...boxes.map((b) => b.bottom));
    target = { cx: (left + right) / 2, cy: (top + bottom) / 2, w: right - left, h: bottom - top, rad: 0 };
    light(measured[0]?.spots ?? [], instant);

    if (views.length < 2) return;
    let i = 0;
    viewTimer = setInterval(async () => {
      i = (i + 1) % views.length;
      if (await open(views[i])) light(measured[i]?.spots ?? [], true);
    }, VIEW_TIME);
  }

  $: if (rootEl && step) show(step);

  // ─── SHAPES (all derived from the tweened spot) ───
  const fmt = (n: number) => n.toFixed(1);

  // Regular hexagon inscribed in a w×h box (pointy-top or flat-top).
  function hexPath(cx: number, cy: number, w: number, h: number, isPointy: boolean): string {
    const pts = isPointy
      ? [[cx, cy - h / 2], [cx + w / 2, cy - h / 4], [cx + w / 2, cy + h / 4],
         [cx, cy + h / 2], [cx - w / 2, cy + h / 4], [cx - w / 2, cy - h / 4]]
      : [[cx + w / 2, cy], [cx + w / 4, cy + h / 2], [cx - w / 4, cy + h / 2],
         [cx - w / 2, cy], [cx - w / 4, cy - h / 2], [cx + w / 4, cy - h / 2]];
    return pts.map(([x, y], i) => `${i ? 'L' : 'M'}${fmt(x)} ${fmt(y)}`).join(' ') + ' Z';
  }

  function roundedRectPath(cx: number, cy: number, w: number, h: number, rad: number): string {
    const x = cx - w / 2;
    const y = cy - h / 2;
    const r = Math.max(0, Math.min(rad, w / 2, h / 2));
    return (
      `M${fmt(x + r)} ${fmt(y)} H${fmt(x + w - r)} A${fmt(r)} ${fmt(r)} 0 0 1 ${fmt(x + w)} ${fmt(y + r)} ` +
      `V${fmt(y + h - r)} A${fmt(r)} ${fmt(r)} 0 0 1 ${fmt(x + w - r)} ${fmt(y + h)} ` +
      `H${fmt(x + r)} A${fmt(r)} ${fmt(r)} 0 0 1 ${fmt(x)} ${fmt(y + h - r)} ` +
      `V${fmt(y + r)} A${fmt(r)} ${fmt(r)} 0 0 1 ${fmt(x + r)} ${fmt(y)} Z`
    );
  }

  $: outline = $spots
    .filter((s) => s.w > 4)
    .map((s) =>
      shape === 'rect'
        ? roundedRectPath(s.cx, s.cy, s.w, s.h, s.rad)
        : hexPath(s.cx, s.cy, s.w, s.h, pointy)
    )
    .join(' ');
  // Screen rectangle + outline, even-odd → the outline is a hole.
  $: clip = W && H ? `path(evenodd, "M0 0 H${W} V${H} H0 Z ${outline}")` : 'none';

  // ─── CARD PLACEMENT ───
  // Welcome card: centered. Spotlight step: below the target if it fits,
  // else above, else beside it (right, then left) if the card fits there,
  // else on the roomier side and only as tall as that side — its text then
  // scrolls, so the card doesn't sit on what it points at.
  // Decided from `target` (not the tween) so it never flips mid-animation;
  // the card itself animates via a CSS transition on left/top.
  let cardH = 0;
  let scrollEl: HTMLDivElement;
  let naturalH = 0;      // the card's height with all of its text showing
  let moreBelow = false; // text continues under the visible part

  function updateFade() {
    if (scrollEl) moreBelow = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight > 2;
  }

  async function measureCard() {
    await tick();
    if (!scrollEl || !cardEl) return;
    naturalH = cardEl.offsetHeight - scrollEl.clientHeight + scrollEl.scrollHeight;
    updateFade();
  }

  $: if (scrollEl && step && cardH && cardW) measureCard();
  const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

  $: wide = !!step?.wide;
  $: landscape = W > H;
  $: spotlightMaxW = landscape ? CARD_MAX_W_WIDE : CARD_MAX_W;
  // Where a card right of the highlights starts: at the rail, unless the target itself
  // lies beyond it (MissionTV), then right next to the target.
  $: startRight = target.cx - target.w / 2 < railX ? railX : target.cx + target.w / 2 + CARD_GAP;
  $: spaceRight = W - EDGE - startRight;
  // The card sits there as long as at least the narrow width is free, and shrinks with
  // the free space (no jumps while resizing). A wide step always sits there in landscape.
  $: fitsRight = !isWelcome && (wide ? landscape : spaceRight >= CARD_MAX_W);
  $: cardW = wide
    ? frameRight - (landscape ? startRight : frameLeft)
    : Math.min(
        isFullscreen ? CARD_MAX_W_FULLSCREEN : isWelcome ? CARD_MAX_W_WELCOME : fitsRight ? Math.min(CARD_MAX_W_WIDE, spaceRight) : spotlightMaxW,
        Math.max(0, W - 2 * EDGE)
      );
  $: spaceLeft = target.cx - target.w / 2 - CARD_GAP - EDGE;
  $: cardLeft =
    side === 'right' ? startRight
    : side === 'left' ? target.cx - target.w / 2 - CARD_GAP - cardW
    : wide ? frameLeft
    : clamp(target.cx - cardW / 2, EDGE, Math.max(EDGE, W - cardW - EDGE));
  $: belowTop = target.cy + target.h / 2 + CARD_GAP;
  $: aboveTop = target.cy - target.h / 2 - CARD_GAP - cardH;
  $: spaceBelow = H - EDGE - belowTop;
  $: spaceAbove = target.cy - target.h / 2 - CARD_GAP - EDGE;
  $: wantedH = naturalH || cardH;
  // Without room on the right (narrow screens, targets in the right half) the card goes
  // below or above the target, and beside it only when neither holds the whole card.
  $: fitsVertically = isWelcome || (!fitsRight && (wantedH <= spaceBelow || wantedH <= spaceAbove));
  $: side = fitsRight ? 'right' : fitsVertically ? null : spaceLeft >= cardW ? 'left' : null;
  // Set only when no side holds the whole card.
  $: maxH =
    fitsVertically ? 0
    : side ? (wantedH <= H - 2 * EDGE ? 0 : H - 2 * EDGE)
    : Math.min(wantedH, Math.max(spaceBelow, spaceAbove, CARD_MIN_H));
  $: sideH = maxH || wantedH;
  $: cardTop =
    isWelcome ? clamp((H - cardH) / 2, EDGE, Math.max(EDGE, H - cardH - EDGE))
    : side ? clamp(target.cy - sideH / 2, EDGE, Math.max(EDGE, H - sideH - EDGE))
    : !maxH ? (wantedH <= spaceBelow ? belowTop : aboveTop)
    : spaceBelow >= spaceAbove ? Math.min(belowTop, Math.max(EDGE, H - maxH - EDGE))
    : EDGE;

  // ─── NAVIGATION ───
  function focusPrimary() {
    tick().then(() => nextBtn?.focus({ preventScroll: true }));
  }

  function next() {
    if (isLast) return finish();
    index += 1;
    focusPrimary();
  }

  function back() {
    if (isFirst) return;
    index -= 1;
    focusPrimary();
  }

  /** The person went through (or skipped) the tour. */
  function finish() {
    finishTour(true);
  }

  /** Nothing to show (no target found) — close without counting it as seen. */
  function bail() {
    finishTour(false);
  }

  // Capture phase + stopImmediatePropagation: while the tour is up, Escape
  // must dismiss *only* the tour — EntityDetails' own window-level Escape
  // handler would otherwise close the whole panel behind it.
  function onKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); finish(); return; }
    if (e.key === 'ArrowRight') { e.preventDefault(); e.stopImmediatePropagation(); next(); return; }
    if (e.key === 'ArrowLeft') { e.preventDefault(); e.stopImmediatePropagation(); back(); return; }

    // Minimal focus trap: the corner buttons behind the overlay are still
    // tabbable, and Enter on one of them would act through the dim layer.
    if (e.key === 'Tab' && cardEl) {
      const focusables = Array.from(cardEl.querySelectorAll('button'));
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (!cardEl.contains(active)) { e.preventDefault(); first.focus(); }
      else if (e.shiftKey && active === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
    }
  }

  // ─── LIFECYCLE ───
  let resizeObserver: ResizeObserver | undefined;
  const gradId = 'onb_grad_' + Math.random().toString(36).slice(2);
  const glowId = 'onb_glow_' + Math.random().toString(36).slice(2);

  onMount(async () => {
    // Let the target finish its first layout pass (HexMenu settles its
    // scale in its own onMount / ResizeObserver) before measuring anything.
    await tick();
    await new Promise<void>((res) => requestAnimationFrame(() => res()));

    // Skip spotlight steps whose target doesn't exist rather than
    // spotlighting nothing. Welcome cards have no target and always stay.
    // (Targets behind a closed menu appear only when their step is up.)
    list = steps.filter((s) => {
      if (!s.target || s.menu) return true; // views carry no target of their own
      const ok = targetsOf(s).every((id) => !!findNode(id));
      if (!ok) {
        console.warn(
          `[onboarding] no element with data-node-id / data-onboarding="${s.target}" — step skipped`
        );
      }
      return ok;
    });
    if (!list.length) { bail(); return; }

    await tick();
    await show(list[index], true);
    if (!rootEl) return; // closed while the first step was measured
    ready = true;
    focusPrimary();

    // Window resize, orientation change, landscape↔portrait switch: the
    // targets move, so the spotlight has to follow. One frame of delay lets
    // the target's own ResizeObserver (registered earlier) re-layout first.
    resizeObserver = new ResizeObserver(() => requestAnimationFrame(() => step && show(step, true)));
    resizeObserver.observe(rootEl);
  });

  let visibleIntroLines = 0;
  let introTimers: ReturnType<typeof setTimeout>[] = [];

  function clearIntroTimers() {
    introTimers.forEach(clearTimeout);
    introTimers = [];
  }

  function startIntroSequence() {
    clearIntroTimers();
    visibleIntroLines = 0;

    if (!isFullscreen || reduceMotion) {
      visibleIntroLines = introLines.length;
      return;
    }

    introLines.forEach((_, i) => {
      const timer = setTimeout(() => {
        visibleIntroLines = i + 1;
      }, INTRO_START_DELAY + INTRO_LINE_GAP * i);

      introTimers.push(timer);
    });
  }

  $: if (isFullscreen && ready) {
    startIntroSequence();
  }

  onDestroy(() => {
    clearIntroTimers();
    clearInterval(viewTimer);
    scrolledFrom.forEach((top, panel) => (panel.scrollTop = top));
    run += 1;
    if (resizeObserver) resizeObserver.disconnect();
  });
</script>

<svelte:window on:keydown|capture={onKeydown} />

<div
  class="onb"
  class:ready
  use:portal
  bind:this={rootEl}
  role="dialog"
  aria-modal="true"
  aria-labelledby="onb-title"
>
  <!-- Swallows every pointer event (the hole in .dim would let them through) -->
  <div class="shield"></div>

  <div class="dim" style="clip-path: {clip}; -webkit-clip-path: {clip};"></div>

  <svg class="ring" width={W} height={H} viewBox="0 0 {W} {H}" aria-hidden="true">
    <defs>
      <linearGradient id={gradId} x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="#335bf4" />
        <stop offset="100%" stop-color="#2ae9c9" />
      </linearGradient>
      <filter id={glowId} x="-30%" y="-30%" width="160%" height="160%">
        <feGaussianBlur stdDeviation="5" result="blur" />
        <feMerge>
          <feMergeNode in="blur" />
          <feMergeNode in="SourceGraphic" />
        </feMerge>
      </filter>
    </defs>
    {#if outline}
      <path
        d={outline}
        fill="none"
        stroke="url(#{gradId})"
        stroke-width="3"
        stroke-linejoin="round"
        filter="url(#{glowId})"
      >
        <animate attributeName="stroke-opacity" values="0.65;1;0.65" dur="2.2s" repeatCount="indefinite" />
      </path>
    {/if}
  </svg>

  {#if ready && step}
    <div
      class="card glass-window"
      class:welcome={isWelcome}
      class:fullscreen={isFullscreen}
      bind:this={cardEl}
      bind:clientHeight={cardH}
      style="left:{cardLeft}px; top:{cardTop}px; width:{cardW}px; text-align:{align}; {maxH ? `max-height:${maxH}px;` : ''}"
    >
      <div class="scroll" class:more={moreBelow && !isFullscreen} bind:this={scrollEl} on:scroll={updateFade}>
      {#key index}
        {#if isFullscreen}
          <div class="body intro">
              {#each introLines.slice(0, visibleIntroLines) as line, i}
                <p
                  class="intro-line"
                  in:fly={{
                    y: 18,
                    duration: reduceMotion ? 0 : 600
                  }}
                >{line}</p>
              {/each}
              {#if visibleIntroLines >= introLines.length}
                <h2
                  id="onb-title"
                  class="intro-title"
                  in:fly={{
                    y: 18,
                    duration: reduceMotion ? 0 : 700,
                    delay: 350
                  }}
                >{step.title}</h2>
              {/if}
          </div>
        {:else}
          <div class="body" in:fly={{ y: 8, duration: reduceMotion ? 0 : 240 }}>
            {#if list.length > 1}
              <div class="meta">
                <span class="progress">{ONBOARDING_LABELS.progress(index + 1, list.length)}</span>
                <span class="dots" aria-hidden="true">
                  {#each list as _, i}
                    <i class:active={i === index}></i>
                  {/each}
                </span>
              </div>
            {/if}

            <h2 id="onb-title">{step.title}</h2>
            {#if step.comingSoon}
              <span class="soon-badge">{strings.comingSoon}</span>
            {/if}
            {#each step.text.split('\n\n') as para}
              <p class:quote={para === step.quote}>{para}</p>
            {/each}
          </div>
        {/if}
      {/key}
      </div>

      <div class="footer">
        {#if !isLast}
          <button class="link" on:click={finish}>{ONBOARDING_LABELS.skip}</button>
        {:else}
          <span></span>
        {/if}
        <div class="actions">
          {#if !isFirst}
            <button class="ghost" on:click={back}>{ONBOARDING_LABELS.back}</button>
          {/if}
          <button class="primary" bind:this={nextBtn} on:click={next}>
            {step.cta ?? (isLast ? ONBOARDING_LABELS.done : ONBOARDING_LABELS.next)}
          </button>
        </div>
      </div>
    </div>
  {/if}
</div>

<style>
  .onb {
    position: fixed; /* lives in document.body (see `portal` in the script) */
    inset: 0;
    z-index: 20000; /* above the corner buttons (1000), the details (22) and the menu's windows (9999) */
    overflow: hidden;
    opacity: 0;
    transition: opacity 0.35s ease;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    -webkit-font-smoothing: antialiased;
    color: #fff;
  }

  .onb.ready {
    opacity: 1;
  }

  .shield {
    position: absolute;
    inset: 0;
  }

  /* Dark + blur everywhere except the hexagon-shaped hole (clip-path is set
     inline from the tweened spotlight). --onb-blur is the one knob to turn
     down if blurring over the Cesium canvas is too heavy on weak phones. */
  .dim {
    position: absolute;
    inset: 0;
    background: rgba(6, 9, 20, 0.66);
    -webkit-backdrop-filter: blur(var(--onb-blur, 6px));
    backdrop-filter: blur(var(--onb-blur, 6px));
    pointer-events: none;
  }

  .ring {
    position: absolute;
    left: 0;
    top: 0;
    pointer-events: none;
    overflow: visible;
  }

  /* ─── Card — same glass language as the corner buttons ─── */
  .card {
    position: absolute;
    box-sizing: border-box;
    max-height: calc(100% - 32px);
    display: flex;
    flex-direction: column;
    padding: 20px 22px 18px;
    transition:
      left 0.38s cubic-bezier(0.22, 1, 0.36, 1),
      top 0.38s cubic-bezier(0.22, 1, 0.36, 1);
  }

  /* Only the text scrolls (small landscape phones, long welcome cards);
     the footer with the buttons stays pinned inside the card. */
  .scroll {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
  }

  /* A soft edge says that there is more to scroll to. */
  .scroll.more {
    -webkit-mask-image: linear-gradient(#000 calc(100% - 40px), transparent);
    mask-image: linear-gradient(#000 calc(100% - 40px), transparent);
  }

  .meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 10px;
  }

  .progress {
    font-size: 12px;
    letter-spacing: 0.5px;
    text-transform: uppercase;
    color: rgba(255, 255, 255, 0.55);
  }

  .dots {
    display: flex;
    gap: 6px;
    padding-right: 1px; /* room for the active dot, which grows by 25% (about 0.9px) */
  }

  .dots i {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: rgba(255, 255, 255, 0.25);
    transition: background 0.25s, transform 0.25s;
  }

  .dots i.active {
    background: #2ae9c9;
    transform: scale(1.25);
  }

  h2 {
    margin: 0 0 8px;
    font-size: 22px;
    line-height: 1.2;
    letter-spacing: 0.5px;
    background: linear-gradient(90deg, #8fb0ff, #2ae9c9);
    -webkit-background-clip: text;
    background-clip: text;
    -webkit-text-fill-color: transparent;
    color: transparent;
    display: inline-block;
    text-wrap: balance; /* long titles split evenly instead of leaving one word */
  }

  h2 + .soon-badge {
    margin-left: 10px;
  }

  p {
    margin: 0;
    font-size: 15px;
    line-height: 1.5;
    color: rgba(255, 255, 255, 0.88);
    white-space: pre-line; /* a single "\n" in steps.ts stays a line break */
    text-wrap: pretty;     /* avoids one-word last lines where supported */
  }

  p.quote {
    color: #fff;
    font-style: italic;
    font-weight: 700;
    font-size: 1.2em;
  }

  /* "\n\n" in steps.ts = paragraph break, spaced tighter than a blank line */
  p + p {
    margin-top: 0.75em;
  }

  /* Prologue: no card chrome, just type on the dim backdrop */
  .card.fullscreen {
    background: transparent;
    border: none;
    box-shadow: none;
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
    padding: 28px 20px 22px;
  }

  .intro {
    display: flex;
    flex-direction: column;
    align-items: center;
    /* Shrinks with the screen height so the whole prologue fits a 360 × 640 phone. */
    gap: clamp(10px, 2.4dvh, 22px);
    padding: 8px 0;
  }

  /* Beats `.card.welcome p`, which would otherwise set the line height. */
  .card.fullscreen .intro-line {
    line-height: 1.4;
  }

  .intro-line {
    margin: 0;
    text-align: center;
    color: rgba(255, 255, 255, 0.85);
    white-space: pre-line;
  }

  /* "There is." — the line right before the payoff — lands harder */
  .intro-line:last-of-type {
    color: #fff;
    font-weight: 700;
  }

  .intro-title {
    margin: 20px 0 0;
    line-height: 1.2;
    text-align: center;
    letter-spacing: 0.3px;
    text-transform: uppercase;
    background: linear-gradient(90deg, #8fb0ff, #2ae9c9);
    -webkit-background-clip: text;
    background-clip: text;
    -webkit-text-fill-color: transparent;
    color: transparent;
    text-wrap: balance;
  }

  /* Welcome cards: bigger type, more air */
  .card.welcome {
    padding: 26px 28px 22px;
  }

  .card.welcome h2 {
    font-size: 20px;
  }

  .card.welcome p {
    font-size: 16px;
    line-height: 1.55;
  }

  .footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex: 0 0 auto;
    margin-top: 18px;
  }

  .actions {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-left: auto;
  }

  button {
    font: inherit;
    font-size: 14px;
    cursor: pointer;
    border-radius: 10px;
    padding: 10px 16px;
    min-height: 40px;
    border: 1px solid transparent;
    transition: background 0.2s, transform 0.2s, box-shadow 0.2s;
  }

  button:focus-visible {
    outline: 2px solid #8fb0ff;
    outline-offset: 2px;
  }

  .primary {
    background: #335bf4;
    color: #fff;
    font-weight: 700;
    box-shadow: 0 0 0 1px rgba(143, 176, 255, 0.5), 0 6px 20px rgba(51, 91, 244, 0.45);
  }

  .primary:hover {
    transform: translateY(-1px);
    box-shadow: 0 0 0 1px rgba(143, 176, 255, 0.8), 0 8px 24px rgba(51, 91, 244, 0.6);
  }

  .ghost {
    background: rgba(255, 255, 255, 0.1);
    border-color: rgba(255, 255, 255, 0.3);
    color: #fff;
  }

  .ghost:hover {
    background: rgba(255, 255, 255, 0.2);
  }

  .link {
    background: none;
    padding-left: 0;
    padding-right: 0;
    color: rgba(255, 255, 255, 0.6);
  }

  .link:hover {
    color: #fff;
  }

  @media (prefers-reduced-motion: reduce) {
    .card,
    .onb,
    .dots i {
      transition: none;
    }
  }
</style>
