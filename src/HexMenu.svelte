<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import Anypay from './hexmenu/Anypay.svelte';
  import Details from './hexmenu/Details.svelte';
  import HexGrid from './hexmenu/HexGrid.svelte';
  import {
    DOMAINS, ANYPAY_OPTIONS, vehicleIdsOf, detailsFor, locationFor, isLocationRequired,
    MODES, SHORTCUT_MODES, ACTIONS, FORM_STEP_LABELS, HEXES, lockOf, changeMode, NO_SELECTION,
    type LocationValue,
  } from './hexmenu/domains';
  import { HEX_MESSAGES } from './hexmenu/hexMessages';
  import { missingFields } from './orchestrator/SharedValidationRules';
  import { canOpenLocation } from './hexmenu/Location';
  import { LIVE_PICKUP } from './live/liveRoutePick';
  import { recall, remember, readVehicleDetails, saveVehicleDetails } from './orchestrator/deviceStore';
  import {
    BASE_COL, BASE_ROW, BASE_R, MIN_COLS_VISIBLE, MIN_ROWS_VISIBLE,
    hexCenter, hexPath, computeNeededBox, computeBgHexes, globeMiddleX, wrapLabel, fitLabelFont,
  } from './hexmenu/geometry';
  import { pick, location as deviceLocation } from './cesium/api';
  import { shell } from './shared/shell';
  import {
    appStore, askForApp, clearError, finishRepick, requestSubmit, requestEndSearch, setMenuOnMap, showTooltip,
    openMenuWindow, toggleMenuWindow, dismissMenuWindow, closeMenuWindow, takeOperatorReplay, takeLocationAnswer,
  } from './orchestrator/appStore';

  // HexMenu is the container for the whole hex system: it owns the
  // hex-root that deliberately spans the entire viewport (see below),
  // because the decorative hex background continues underneath the
  // globe. It measures its own usable rectangle via ResizeObserver, and
  // derives everything else — scale, the interactive menu's layout, and
  // the layout values HexGrid needs to draw the background — from that.
  // No external caller computes or passes any of this in anymore.

  // ─── RESPONSIVE SCALE (drives EVERYTHING: background + menu) ───
  let rootEl;
  let resizeObserver;

  // Full screen size — used for the decorative background hex tiling
  // (bgHexes), which is meant to cover the whole screen regardless of
  // where the menu itself is allowed to scale into.
  let vw = 1024;
  let vh = 768;

  // anchorCol/anchorRow: where the menu starts in the hex grid (drag
  // moves these — see draggable() further down). Declared here, ahead
  // of the rest of "MENU GEOMETRY", because the scale calculation
  // below needs their live values too — including while dragging.
  let anchorCol = 0;
  let anchorRow = 0;

  function applySize(width, height) {
    vw = width;
    vh = height;
  }

  // ─── USABLE MENU AREA ───
  // hex-root spans the full workspace (vw × vh above), but the
  // *interactive* menu must only scale into the half of it that belongs
  // to the menu (left in landscape, top in portrait); the windows that
  // use the other half stand in the OverlayLayer. If that split ever
  // changes, it needs to change here and in those windows' CSS too;
  // HexMenu needs nothing passed in from App.svelte to know its own
  // usable area.
  // Same rule as CSS `orientation`: a square window is portrait.
  $: landscape  = vw > vh;
  $: menuWidth  = landscape ? vw / 2 : vw;
  $: menuHeight = landscape ? vh : vh / 2;

  // ─── WORST-CASE BOX: measured, not derived ───
  // computeNeededBox (from geometry.ts) probes a MIN_COLS_VISIBLE ×
  // MIN_ROWS_VISIBLE grid through the exact same hexCenter() used for
  // the real nodes, at the current anchor position. This guarantees the
  // box always matches whatever hexCenter() actually does — no separate
  // formula to keep in sync by hand, and no assumption baked in about
  // which rows end up wider because of colShift/xOffset. If hexCenter()
  // ever changes, this keeps working without edits here.
  //
  // Probed at BASE_* (unscaled) units. anchorCol/anchorRow are included
  // as live dependencies, so dragging the menu can never let it escape
  // the guaranteed minimum area — scale recomputes right along with it.
  $: neededBox = computeNeededBox(
    MIN_COLS_VISIBLE, MIN_ROWS_VISIBLE,
    anchorCol, anchorRow, BASE_COL, BASE_ROW, BASE_R
  );

  // Scaled against menuWidth/menuHeight (the menu's own half), NOT the
  // full-screen vw/vh — otherwise the menu thinks it has twice the
  // space it actually gets before the globe overlaps it.
  const PORTRAIT_LAYOUT_MARGIN = 0.075;
  $: scale = Math.min(
  1,
  menuWidth / neededBox.width,
  menuHeight / (neededBox.height * (landscape ? 1 : 1 + PORTRAIT_LAYOUT_MARGIN))
  );

  $: COL = BASE_COL * scale;
  $: ROW = BASE_ROW * scale;
  $: R   = BASE_R   * scale;
  $: FONT = Math.max(8, 11 * scale);
  // Width of a (pointy-top) hexagon; a label line has to fit into it.
  $: HEX_W = Math.sqrt(3) * R;
  const MIN_LABEL_FONT = 6;

  // ─── BACKGROUND HEX TILES ───
  // Computed here (HexMenu owns the hex-system's scaling/layout) and
  // handed down to HexGrid.svelte, which only draws them.
  // What the window has beyond vw × vh bounds the safety distance on each side.
  $: bgHexes = computeBgHexes(vw, vh, window.innerWidth - vw, window.innerHeight - vh, COL, ROW);

  // ─── GLOBE MIDDLE ───
  // The globe layer, the loading bar and the zoom notice stand on this one value (landscape only).
  const BBQ_COL = MODES.findIndex((m) => m.id === 'bbq');
  $: if (rootEl && vw) {
    const x = globeMiddleX(BBQ_COL, window.innerWidth - rootEl.getBoundingClientRect().left, COL, ROW);
    document.documentElement.style.setProperty('--globe-x', `${x}px`);
  }

  // ─── AMBIENT LIGHT ───
  let light;
  let moveLightInterval;

  function moveLight() {
    if (!light) return;
    const edge = Math.floor(Math.random() * 4);
    let startX, startY, endX, endY;
    switch (edge) {
      case 0: startX = Math.random()*vw; startY = 0;  endX = Math.random()*vw; endY = vh; break;
      case 1: startX = vw; startY = Math.random()*vh; endX = 0; endY = Math.random()*vh; break;
      case 2: startX = Math.random()*vw; startY = vh; endX = Math.random()*vw; endY = 0; break;
      default: startX = 0; startY = Math.random()*vh; endX = vw; endY = Math.random()*vh; break;
    }
    light.style.left = `${startX}px`;
    light.style.top = `${startY}px`;
    const dist = Math.hypot(endX - startX, endY - startY);
    light.style.transition = `transform ${dist/150}s ease-out`;
    light.style.transform = `translate(${endX-startX}px, ${endY-startY}px)`;
    setTimeout(() => {
      if (light) {
        light.style.left = `${endX}px`; light.style.top = `${endY}px`;
        light.style.transform = 'translate(0,0)';
      }
    }, (dist/150)*1000 + 100);
  }

  // ─── AMBIENT MESSAGES ───
  // Content lives in hexMessages.ts — see that file's comment.
  let messageElement;
  let showMessageTimeout;

  function showMessage() {
    if (!messageElement) return;
    const mw = 300, mh = 200;
    const x = 20 + Math.random() * Math.max(20, vw - mw - 40);
    const y = 20 + Math.random() * Math.max(20, vh - mh - 40);
    messageElement.style.left = `${x}px`;
    messageElement.style.top = `${y}px`;
    messageElement.innerHTML = HEX_MESSAGES[Math.floor(Math.random()*HEX_MESSAGES.length)];
    messageElement.style.opacity = '1';
    if (showMessageTimeout) clearTimeout(showMessageTimeout);
    showMessageTimeout = setTimeout(() => {
      if (messageElement) messageElement.style.opacity = '0';
      showMessageTimeout = setTimeout(showMessage, 5000);
    }, 10000);
  }

  // ─── DOMAIN / MODEL TABLE ───
  // Sourced entirely from domains.ts (see import above). One entry per
  // domain, each with its own model list (length varies — 1 to 4). A
  // domain with <= 1 model has no model-selection row at all; the form
  // appears right after the domain is picked, using that single model
  // as the "effective model" for its AnyPay/Location/Details config. A
  // model with an empty anypay[] (only Social, today) makes the ANYPAY
  // hex disappear from the form entirely — no special-casing needed,
  // it all falls out of the domains.ts table.

  // ─── SELECTIONS ───
  // Every value here is independent state that a click only ever flips
  // on its own node; a row is only ever hidden because its *parent*
  // selection was cleared, never reset explicitly — with one
  // deliberate exception: selAction. Switching selAction (OFFER↔SEARCH,
  // or a shortcut mode's own two buttons) never clears anything
  // downstream — domain, model, anypay, details, and location all
  // survive an action switch, since selAction isn't a parent of any of
  // them, it's a sibling. Only an actual change to domain or model
  // (a real parent) still invalidates what depends on it. SUBMIT no
  // longer clears the slate either — selections persist after
  // dispatch, so the same intent can be re-submitted under a different
  // action without re-entering anything.
  //
  // selAction is the one shared ACTION concept for every mode — a
  // shortcut mode (see activeShortcut below) and 'listings' just show
  // different row-1 buttons for the same underlying ACTIONS[].id value.
  // Under a shortcut mode, picking an action also fixes selDomain/
  // selModel internally, from that shortcut's own config — no domain/
  // model choice of its own, it's a fixed binding onto the same
  // DOMAINS table 'listings' uses.
  //
  // Row 0 (header):      MODES (from domains.ts)
  // Row 1:
  //   under a shortcut mode: activeShortcut.actions → selAction
  //   under the genericFlow mode: ACTIONS → selAction
  //   any other mode:            its own placeholderNodes, if any (unchanged, no flow wired up)
  // Row 2+ (listings):   domain (from DOMAINS)
  // Row +1 (listings):   model — only rendered if the domain has > 1 selectable models
  // Last row:             LOCATION / DETAILS / [ANYPAY] / SUBMIT-or-SEARCH
  //   - a shortcut mode lands on this row right under its action row
  //   - 'listings' lands here after domain (+ model, if any)
  //   - ANYPAY is only shown if the effective model has anypay options
  let selMode = null;      // null | one of MODES[].id
  let selAction = null;    // null | one of ACTIONS[].id (shared by every mode)
  let selDomain = null;    // null | one of DOMAINS[].id
  let selModel = null;     // null | a model id from the selected domain
  let selAnypay = [];      // array of ANYPAY_OPTIONS[].id — multi-select
  let detailsValues: Record<string, unknown> = {};  // { interactionMode, title, categoryId|categoryIds, date, description, contact }
  let selLocation: LocationValue | null = null;
  // What was chosen under LISTINGS, while another mode (or none) is up (`changeMode` in domains.ts).
  let kept = NO_SELECTION;

  // The first-run tour opens rows just to point at them: no click, so no agreement and no events.
  // It is applied once per tour step: `tourMenu` is a new object only when the tour moves on.
  let tour = null;
  $: if ($appStore.tourMenu !== tour) {
    tour = $appStore.tourMenu;
    applyTour(tour);
  }
  // The page runs in a browser, not in an app: the hexes that need the app only say so (`requiresApp` in domains.ts).
  const inBrowser = !shell();
  let touring = false;

  function applyTour(t) {
    if (!t && !touring) return;
    touring = !!t;
    selMode = t?.mode ?? null;
    selAction = t?.action ?? null;
    selDomain = t?.domain ?? null;
    selModel = null;
  }

  // Mission 1 completed on this device: Mission 2 is open (see `lockOf` in domains.ts).
  $: missionsUnlocked = !!$appStore.device.missionsUnlocked;

  const DOMAIN_IDS = new Set(DOMAINS.map(d => d.id));

  // Which placeholder id opens which mission window (shown by OverlayLayer.svelte). Same pattern as
  // FORM_STEP_LABELS' location/details/anypay ids: domains.ts owns the ids and labels (see MODES → 'next' →
  // placeholderNodes), the window each one opens is UI wiring and stays literal here. Only m1/m2/m3 are wired;
  // m4 is locked in domains.ts and never gets here.
  const MISSION_WINDOWS: Record<string, 'mission1' | 'mission2' | 'omnipedia'> = { m1: 'mission1', m2: 'mission2', m3: 'omnipedia' };

  // ─── FLAGS OF A HEX ───
  // `requiresOperatorAgreement`, `requiresApp` and `locked` sit in domains.ts on a mode, an action or a placeholder hex
  // of a mode; HexMenu only asks by id, whatever kind of hex it is.
  const appTextOf = (id: string) => HEXES.find(h => h.id === id)?.requiresApp;

  // ─── OPERATOR AGREEMENT ───
  // The first-ever click on a gated hex (LIVE, OFFER, mission 2) opens
  // the OperatorAgreement window instead of doing what the click would normally do.
  // Which hexes are gated is data, not a literal here: `requiresOperatorAgreement: true`
  // in domains.ts, same "domains.ts owns the ids, HexMenu only asks a flag"
  // split as genericFlow. Accepting remembers one flag on the device and the Store hands the held hex back
  // (`operatorReplay`), which is tapped again below; closing without accepting leaves everything untouched, so the
  // next click on a gated hex asks again. Every other hex (SEARCH, the other missions, ...) never reaches this check.
  $: operatorAccepted = !!$appStore.device.operatorAccepted;

  function requiresOperatorAgreement(id) {
    return HEXES.some(h => h.id === id && h.requiresOperatorAgreement);
  }

  $: if ($appStore.operatorReplay) {
    const held = takeOperatorReplay();
    if (held) go(held);
  }

  function toggle(currentVal, id) {
    return currentVal === id ? null : id;
  }

  // The active MODES entry, if any — drives isGenericFlow (below) the
  // same way activeShortcut drives the shortcut-mode path. HexMenu
  // never compares selMode to a literal id anywhere; it only asks
  // "does the active mode have this flag/binding".
  $: activeMode = selMode ? MODES.find(m => m.id === selMode) || null : null;
  $: isGenericFlow = !!activeMode?.genericFlow;

  // The shortcut config for the current mode, if any (see
  // SHORTCUT_MODES in domains.ts) — null when the active mode has no
  // fixed binding. Drives shortcutNodes below and effectiveModel's
  // resolution.
  $: activeShortcut = SHORTCUT_MODES.find(s => s.modeId === selMode) || null;

  // Current domain object + the model that's actually "in effect" for
  // AnyPay purposes: either the one the user picked, or — for domains
  // with only one selectable model — that single model automatically.
  //
  // listableModels excludes `internalOnly` models (today: ridehailing)
  // from the Listings model row — those are only reachable via a
  // shortcut mode's fixed binding (activeShortcut, resolved directly
  // against currentDomain.models below), never via this hex row, so the
  // existing Move models (vehicle_exchange, p2p_vehicle_rental,
  // route_sharing) stay exactly as they were, unaffected by
  // ridehailing now living in the same table.
  $: currentDomain = selDomain ? DOMAINS.find(d => d.id === selDomain) : null;
  $: listableModels = currentDomain ? currentDomain.models.filter(m => !m.internalOnly) : [];
  $: hasModelChoice = listableModels.length > 1;
  $: effectiveModel = !currentDomain ? null
    : activeShortcut ? (currentDomain.models.find(m => m.id === selModel) || null)
    : hasModelChoice ? (listableModels.find(m => m.id === selModel) || null)
    : (listableModels[0] || null);
  $: showTooltip(effectiveModel);

  // Assembles the outward-facing submit payload from the current
  // selections — unchanged from the existing implementation, just
  // placed here since it reads HexMenu's own selection state directly
  // (selDomain/selModel/selAction/selAnypay/detailsValues/selLocation
  // already match its parameter-free reads 1:1).
  function buildPayload() {
    // Only the category field the current schema asks for: a value left over from the other action must not travel along.
    const values = { ...detailsValues };
    if (detailsSchema?.category) delete values[detailsSchema.category.multi ? 'categoryId' : 'categoryIds'];
    // The vehicle travels as the list of vehicles it stands for ("both" is both of them).
    if (detailsSchema?.vehicle) {
      values.vehicleIds = vehicleIdsOf(values.vehicle);
      delete values.vehicle;
    } else {
      delete values.vehicle;
    }
    // Recognition marks never go into the public content: they stay on this device and reach the matched rider only.
    delete values.plate;
    delete values.color;
    // A search names a day, an offer a date and time with its zone: only the one of this form travels.
    if (detailsSchema?.date?.dayOnly) {
      delete values.date;
      delete values.timeZone;
    } else {
      delete values.day;
    }

    return {
      tags: [
        ['domain', selDomain],
        ['model', effectiveModel.id],
        ['action', selAction],
      ],
      content: JSON.stringify({
        // A model without the in-person/online/both selector is in person by
        // definition — but every listing states it explicitly.
        ...(inPersonOnlyModel ? { interactionMode: 'in_person' } : {}),
        ...values,
        anypay: selAnypay,
        location: selLocation,
      }),
    };
  }

  /** The hexes that open a window of the menu. */
  const OPENS_WINDOW = new Set(['anypay', 'details', 'location', ...Object.keys(MISSION_WINDOWS)]);

  function go(id) {
    // While something is being submitted or a live ride is open, nothing here reacts.
    if (locked || didDrag) return;

    clearError();

    // Hide the model tooltip as soon as the user interacts with any hex
    // in the form row (Location / Details / AnyPay / Submit).
    if (
        id === 'location' ||
        id === 'details' ||
        id === 'anypay' ||
        ACTIONS.some(a => a.submitNodeId === id)
      ) {
        showTooltip(null);
      }

    // A hex that needs the app (in a browser) only says so; a closed hex does nothing and asks nothing, so the
    // Operator Agreement below opens only for a hex that can really be used.
    const lock = lockOf(id, inBrowser, missionsUnlocked);
    if (lock === 'app') {
      askForApp(appTextOf(id));
      return;
    }
    if (lock === 'closed') return;

    if (!operatorAccepted && requiresOperatorAgreement(id)) {
      openMenuWindow({ name: 'operatorAgreement', hexId: id });
      return;
    }

    // Any hex that does not open a window of its own takes the open window away (with a question, if it has unsaved work).
    if (!OPENS_WINDOW.has(id)) dismissMenuWindow();

    if (MODES.some(m => m.id === id)) {
      const next = toggle(selMode, id);
      const changed = changeMode(
        selMode,
        next,
        { action: selAction, domain: selDomain, model: selModel, anypay: selAnypay, details: detailsValues, location: selLocation },
        kept,
      );
      kept = changed.kept;
      ({ action: selAction, domain: selDomain, model: selModel, anypay: selAnypay, details: detailsValues, location: selLocation } = changed.selection);
      selMode = next;
      return;
    }
    if (activeShortcut) {
      const a = activeShortcut.actions.find(x => x.id === id);
      if (a) {
        // UI navigation only — the fachliche binding (which domain and
        // model this shortcut points to) comes entirely from
        // activeShortcut, never a literal here. Domain/model are this
        // shortcut's fixed binding, not a per-click choice, so they
        // stay set regardless of which way selAction toggles —
        // anypay/details/location are untouched too, same reasoning
        // as the genericFlow action row above.
        selAction = selAction === a.action ? null : a.action;
        selDomain = activeShortcut.domain;
        selModel = activeShortcut.model;
        return;
      }
    }
    if (isGenericFlow && ACTIONS.some(a => a.id === id)) {
      // Only selAction toggles here. Domain/model (and everything that
      // depends on them — anypay/details/location) are untouched: an
      // OFFER↔SEARCH switch is a change to selAction, not to any
      // higher-level selection, so nothing downstream invalidates.
      selAction = selAction === id ? null : id;
      return;
    }
    if (DOMAIN_IDS.has(id)) {
      selDomain = toggle(selDomain, id);
      selModel = null;
      selAnypay = [];
      detailsValues = {};
      selLocation = null;
      requestEndSearch();
      return;
    }
    if (listableModels.some(m => m.id === id)) {
      selModel = toggle(selModel, id);
      selAnypay = [];
      detailsValues = {};
      selLocation = null;
      requestEndSearch();
      return;
    }
    if (id === 'anypay') { openMenuWindow({ name: 'anypay' }); return; }
    if (id === 'details') { openMenuWindow({ name: 'details' }); return; }
    if (id === 'location') {
      openLocation();
      return;
    }
    if (ACTIONS.some(a => a.submitNodeId === id)) {
      // Hand off via buildPayload() and the Orchestrator's request.
      // No state reset anymore — selections (including selAction)
      // persist after submit, so e.g. an OFFER can be followed by a
      // SEARCH on the same intent without re-entering anything.
      if (!submitReady) return;

        const actionCfg = ACTIONS.find(a => a.id === selAction);
        if (!actionCfg) return;

        const payload = buildPayload();
        console.log(payload);
        requestSubmit(payload, actionCfg.id);
        return;
      }

    if (id in MISSION_WINDOWS) {
      toggleMenuWindow(MISSION_WINDOWS[id]);
      return;
    }
  }

  function onDetailsUpdate(e) {
    detailsValues = { ...detailsValues, [e.detail.key]: e.detail.value };
    if (e.detail.key === 'vehicle' && detailsSchema?.vehicle?.remember) saveVehicle(e.detail.value);
    if (detailsSchema?.vehicle?.identify) {
      // Plate and color belong to the vehicle: choosing one shows its own, typing keeps them for it.
      if (e.detail.key === 'vehicle') detailsValues = { ...detailsValues, ...vehicleDetailsOf(e.detail.value) };
      else if (['plate', 'color'].includes(e.detail.key) && detailsValues.vehicle) {
        const { plate = '', color = '' } = detailsValues as Record<string, string>;
        saveVehicleDetails(detailsValues.vehicle as string, { plate: plate.trim(), color: color.trim() });
      }
    }
    // modal stays open — same as Anypay, the user closes it themselves
    // via the X button once they're done filling things in.
  }

  function onAnypayToggle(e) {
    const id = e.detail.id;
    selAnypay = selAnypay.includes(id) ? selAnypay.filter(x => x !== id) : [...selAnypay, id];
    // modal stays open — the user picks as many as they like, then
    // closes it themselves via the X button
  }

  /** THE ONE WAY to the route dialog: a tap on the Location hex, and "Search Again". */
  function openLocation() {
    const how = canOpenLocation(positionNeeded, positionOk, locationSchema?.source === 'device');
    if (how === 'retry') devicePosition.retry();
    else if (how === 'open') {
      openMenuWindow({
        name: 'location',
        pick: {
          geometry: locationSchema?.geometry ?? 'point',
          initialFrom: selLocation?.geometry === 'route' ? selLocation.from : selLocation?.geometry === 'point' ? selLocation.point : null,
          initialTo: selLocation?.geometry === 'route' ? selLocation.to : null,
          pickup: activeShortcut ? LIVE_PICKUP : null,
        },
      });
    }
  }

  // What the dialog confirmed (a cancel hands over nothing): what was last confirmed stays.
  $: if ($appStore.locationAnswer?.asker === 'hexmenu') {
    const answer = takeLocationAnswer('hexmenu');
    if (answer) {
      selLocation = answer;
      // From here on the pin and the route are drawn from what is chosen, not by the picker.
      pick.clear();
    }
  }

  // ─── DERIVED NODE ROWS ───
  // How a hex looks when `lockOf` (domains.ts) says it is locked: a lock line above the label. Takes the state as
  // arguments (not read inside) so the `$:` blocks below re-run when it changes.
  function lockLook(id: string, label: string, inBrowser: boolean, missionsUnlocked: boolean) {
    const lock = lockOf(id, inBrowser, missionsUnlocked);
    return { label: lock ? `🔒\n${label}` : label, lock };
  }

  $: headerNodes = MODES.map((m, i) => ({
    id: m.id, ...lockLook(m.id, m.label, inBrowser, missionsUnlocked), col: i, lrow: 0,
    dimmed: selMode !== null && m.id !== selMode, selected: m.id === selMode,
  }));

  // A shortcut mode's row-1 buttons (today: LIVE's "I NEED A RIDE" / "I
  // OFFER A RIDE") — fully data-driven off activeShortcut, so HexMenu
  // doesn't know these are about rides at all, only that the active
  // mode has its own fixed set of action buttons.
  $: shortcutNodes = activeShortcut ? activeShortcut.actions.map((a, i) => ({
    id: a.id, label: a.label, col: i, lrow: 1, action: a.action,
    dimmed: selAction !== null && a.action !== selAction, selected: a.action === selAction,
  })) : [];

  $: actionNodes = isGenericFlow ? ACTIONS.map((a, i) => ({
    id: a.id, ...lockLook(a.id, a.label, inBrowser, missionsUnlocked), col: i, lrow: 1, action: a.id,
    dimmed: selAction !== null && a.id !== selAction, selected: a.id === selAction,
  })) : [];

  // A mode with no genericFlow and no shortcut binding just renders its
  // own placeholderNodes as-is (today: 'next') — no literal mode id
  // checked here either.
  // The mission hexes' labels are two lines (see domains.ts), so a locked one is three lines — that's why there is
  // no extra "Coming Soon" line; the lock already says it.
  $: placeholderNodes = activeMode?.placeholderNodes ? activeMode.placeholderNodes.map((m, i) => ({
    id: m.id, ...lockLook(m.id, m.label, inBrowser, missionsUnlocked), col: i, lrow: 1,
  })) : [];

  // Hex-grid wrap width for the domain row — a generic layout choice
  // (how many hexes fit per row before wrapping), not fachliche data,
  // so it stays a local constant here rather than moving to domains.ts.
  const ITEMS_PER_ROW = 4;

  $: showDomains = isGenericFlow && selAction !== null;
  // How many rows the domain grid actually needs — derived from
  // DOMAINS.length, never assumed. This is what lets formLrow (below)
  // stay correct regardless of how many domains a different app's
  // domains.ts declares, instead of baking in "domains always fit in
  // at most 2 rows".
  $: domainRows = showDomains ? Math.ceil(DOMAINS.length / ITEMS_PER_ROW) : 0;
  $: domainNodes = showDomains ? DOMAINS.map((d, i) => ({
    id: d.id, label: d.label, col: i % ITEMS_PER_ROW, lrow: 2 + Math.floor(i / ITEMS_PER_ROW),
    dimmed: selDomain !== null && d.id !== selDomain, selected: d.id === selDomain,
  })) : [];

  $: showModelRow = showDomains && hasModelChoice;
  $: modelRowLrow = 2 + domainRows;
  $: modelNodes = showModelRow ? listableModels.map((m, i) => ({
    id: m.id, label: wrapLabel(m.label), col: i, lrow: modelRowLrow,
    dimmed: selModel !== null && m.id !== selModel, selected: m.id === selModel,
  })) : [];

  // Two independent paths into the form: a shortcut mode (see
  // activeShortcut) skips the domain/model hex rows entirely and drops
  // straight to the form right under its own action row (row 2);
  // 'listings' only reaches it once there's an effective model (either
  // picked, or automatic for single-model domains) — right after
  // however many domain/model rows actually rendered. No row number
  // here is hand-picked; formLrow is 2 (header + action row) plus
  // whatever showed up in between.
  $: showFormShortcut = !!activeShortcut && selAction !== null;
  $: showFormListings = showDomains && !!effectiveModel;
  $: showForm = showFormShortcut || showFormListings;
  $: formLrow = showFormShortcut ? 2 : 2 + domainRows + (showModelRow ? 1 : 0);
  $: activeActionCfg = ACTIONS.find(a => a.id === selAction) || null;

  // AnyPay availability now comes from the same place for both modes —
  // the effective model's table row (this is also what makes the
  // ANYPAY hex disappear entirely for Social, whose model has no anypay
  // relations at all; and stays fully open for ridehailing, whose
  // anypay list is all 5 ids).
  $: anypayAvailable = effectiveModel ? effectiveModel.anypay : [];
  $: showAnypayHex = showForm && anypayAvailable.length > 0;

  // ─── RED → GREEN READINESS CHAIN ───
  // Every "done" flag below is a pure derivation off state that already
  // exists — nothing here is its own source of truth, so there's no way
  // for the readiness chain to drift out of sync with the actual data.
  //
  // detailsSchema/locationSchema come from the same place regardless of
  // path now — effectiveModel — since a shortcut mode resolves to a
  // real model via its fixed binding (see activeShortcut), same as any
  // 'listings' model. detailsFor() is the one place that knows whether
  // a model's Details schema varies by action; HexMenu doesn't need to.
  // ─── DEVICE POSITION ───
  // While a LIVE form is open, the one shared position watch runs
  // (cesium/devicePosition.ts): nothing else reads the GPS. The driver's
  // location IS that position; the rider's pickup is that position, and the
  // drop off is chosen on top of it. The position keeps both up to date.
  // The Location step is only done while the position is there.
  const devicePosition = deviceLocation.position;
  $: livePosition = showFormShortcut;
  // A route starts where the person is, in LIVE and anywhere else.
  $: positionNeeded = livePosition || (showForm && locationRequired && locationSchema?.geometry === 'route');
  let releasePosition: (() => void) | null = null;
  $: {
    if (positionNeeded && !releasePosition) releasePosition = devicePosition.retain();
    else if (!positionNeeded && releasePosition) {
      releasePosition();
      releasePosition = null;
    }
  }
  $: positionOk = $devicePosition.status === 'ok';
  $: positionFix = $devicePosition.fix;

  function samePlace(a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }) {
    return a.latitude === b.latitude && a.longitude === b.longitude;
  }

  // The assignments are made right here, not in a function: Svelte only sees
  // what a block assigns itself, and locationDone has to follow.
  $: if (livePosition && positionFix && locationSchema) {
    const here = { latitude: positionFix.lat, longitude: positionFix.lon };
    if (locationSchema.geometry === 'point') {
      if (selLocation?.geometry !== 'point' || !samePlace(selLocation.point, here)) selLocation = { geometry: 'point', point: here };
    }
  }

  $: detailsSchema = effectiveModel ? detailsFor(effectiveModel, selAction) : null;

  // The in-person/online/both selector shows 'In person' as selected, so
  // that has to be the real value, not an unset one the rest of the app
  // would have to treat as a special case. Re-applies after every reset of
  // detailsValues (model/domain/mode switch).
  // A search asks how to take part, which has no 'both' answer (a `both`
  // listing matches either one) — a 'both' left over from an offer form
  // would be an invalid answer there.
  $: if (
    detailsSchema?.interactionMode &&
    (!detailsValues.interactionMode ||
      (selAction === 'search' && detailsValues.interactionMode === 'both'))
  ) {
    detailsValues = { ...detailsValues, interactionMode: 'in_person' };
  }

  // Listing models without the selector (everything except LIVE's
  // internal-only model): in person, stated explicitly in the payload.
  $: inPersonOnlyModel = !!effectiveModel && !effectiveModel.internalOnly && !detailsSchema?.interactionMode;

  // locationSchema now resolves per-action the same way detailsSchema
  // always has — via locationFor(), mirroring detailsFor() exactly.
  // Reading effectiveModel.location directly here was the actual bug
  // behind the Driver being asked for a destination: ridehailing's
  // location was a single model-wide schema, so 'offer' (Driver) got
  // the exact same route requirement as 'search' (Rider) — there was no
  // way to tell them apart.
  $: locationSchema = effectiveModel ? locationFor(effectiveModel, selAction) : null;

  // Preselection. Must stay above `detailsDone`: Svelte does not see what these functions assign,
  // so only the source order makes the checks below run after them.
  let presetKey = '';
  $: applyPreselect(effectiveModel, selAction, detailsSchema);

  function applyPreselect(model, action, schema) {
    const preset = model?.preselect;
    const key = preset && action && schema?.category ? `${model.id}:${action}` : '';
    if (key === presetKey) return;
    presetKey = key;
    if (!key) return;

    if (!selAnypay.length) selAnypay = [...preset.anypay];
    const { multi } = schema.category;
    const field = multi ? 'categoryIds' : 'categoryId';
    const current = detailsValues[field] as string | string[] | undefined;
    if (!current?.length) detailsValues = { ...detailsValues, [field]: multi ? [preset.category] : preset.category };

    // The vehicle: what this device remembers for the one who remembers it (the driver), otherwise nothing,
    // so a rider is asked every time. A choice left over from the other side is not carried over.
    if (schema.vehicle) {
      const saved = schema.vehicle.remember ? readSavedVehicle() : null;
      const valid = saved && schema.vehicle.options.some((o) => o.id === saved) ? saved : undefined;
      detailsValues = { ...detailsValues, vehicle: valid, ...(schema.vehicle.identify ? vehicleDetailsOf(valid) : {}) };
    }
  }

  /** What this device remembers for the vehicle, as form values (empty if nothing). */
  function vehicleDetailsOf(vehicleId: string | undefined) {
    const kept = vehicleId ? readVehicleDetails(vehicleId) : null;
    return { plate: kept?.plate ?? '', color: kept?.color ?? '' };
  }

  // The driver's vehicle stays on this device.
  function readSavedVehicle(): string | null {
    return recall('vehicle') ?? null;
  }

  function saveVehicle(id: string) {
    remember('vehicle', id);
  }

  let liveWasOpen = false;
  // How the ride ended is only known while it is still on screen.
  let lastRideDone = false;
  // After a ride that was not completed (cancelled, nobody found, connection
  // lost) the person still wants it: everything stays as chosen. A driver's
  // position is read again after every ride.
  // The values are reset right here, not in a function: Svelte only sees
  // assignments made in the block itself, and has to see them to work out
  // locationDone, detailsDone and the GPS fetch again afterwards.
  $: {
    const closed = liveWasOpen && !liveOpen;
    liveWasOpen = liveOpen;
    if (liveOpen) lastRideDone = rideDone;
    if (closed && effectiveModel?.preselect) {
      if (lastRideDone || locationSchema?.source === 'device') {
        selLocation = null;
      }
      if (lastRideDone) {
        selAnypay = [];
        detailsValues = {};
        presetKey = '';
        applyPreselect(effectiveModel, selAction, detailsSchema);
      }
    }
  }

  // Which required fields are still empty: the same check the receiver of a
  // listing makes (SharedValidationRules.missingFields). The three form hexes
  // turn green by it.
  $: missing = effectiveModel
    ? missingFields(effectiveModel, selAction, detailsValues, selLocation, selAnypay)
    : [];
  $: detailsDone = missing.every((field) => field === 'location' || field === 'anypay');
  // An online-only choice needs no location at all: the step disappears and
  // counts as done; any location chosen before is dropped.
  $: locationRequired = isLocationRequired(detailsSchema, detailsValues);
  $: locationDone = !locationRequired || ((!positionNeeded || positionOk) && !missing.includes('location'));

  $: if (!locationRequired && selLocation) selLocation = null;

  // For the map: the chosen mode; the route (the draft while the dialog is open, else the one chosen); and the chosen
  // point (while the dialog is open the picker shows it; the device's own position has its rings).
  $: setMenuOnMap({
    live: !!activeShortcut,
    listings: isGenericFlow,
    pin:
      $appStore.menuWindow !== 'location' && locationSchema?.source !== 'device' && selLocation?.geometry === 'point'
        ? selLocation.point
        : null,
    route:
      locationSchema?.geometry !== 'route'
        ? null
        : $appStore.menuWindow === 'location'
          ? $appStore.locationDraft && { ...$appStore.locationDraft, draft: true }
          : selLocation?.geometry === 'route'
            ? { from: selLocation.from, to: selLocation.to }
            : null,
  });

  /** "Search Again" of a rider: once the ride is gone, the route dialog opens with the drop as it was and the pickup at the GPS position. */
  $: repick = $appStore.repick;
  $: if (repick && !locked) {
    openLocation();
    finishRepick();
  }

  /** Set while a submit is dealt with or a live ride is open. */
  $: locked = $appStore.submitting || $appStore.inFlight || !!$appStore.live || !!$appStore.liveStart;
  /** Whether a live ride is open: after its "Close" the form starts afresh. */
  $: liveOpen = !!$appStore.live;
  /** Whether that ride was completed ("Done" by either side). */
  $: rideDone = $appStore.live?.endReason === 'self_done' || $appStore.live?.endReason === 'partner_done';

  $: anypayDone = !missing.includes('anypay');

  $: submitReady = locationDone && detailsDone && anypayDone;

  // formRow nodes use their own red→green language (see the readiness
  // chain above) instead of the blue "selected" language every other
  // hexagon uses — `done` is the only thing that varies per node here.
  $: formNodes = showForm ? (() => {
    const base = [
      {
        id: 'location',
        label: positionNeeded
          ? $devicePosition.status === 'error'
            ? 'Location — retry'
            : !positionOk
              ? 'Locating…'
              : locationSchema?.source !== 'device' && !locationDone
                ? 'Choose route'
                : FORM_STEP_LABELS.location
          : FORM_STEP_LABELS.location,
        col: 0, lrow: formLrow, formRow: true, done: locationDone,
      },
      { id: 'details',  label: FORM_STEP_LABELS.details,  col: 1, lrow: formLrow, formRow: true, done: detailsDone },
    ];
    if (showAnypayHex) {
      base.push({ id: 'anypay', label: FORM_STEP_LABELS.anypay, col: 2, lrow: formLrow, formRow: true, done: anypayDone });
    }
    const submitCol = showAnypayHex ? 3 : 2;
    base.push({
      id: activeActionCfg.submitNodeId, label: activeActionCfg.submitLabel,
      col: submitCol, lrow: formLrow, formRow: true, done: submitReady,
    });
    // The location step only exists while a location is needed; the steps
    // that remain move up.
    return base
      .filter((n) => n.id !== 'location' || locationRequired)
      .map((n, i) => ({ ...n, col: i }));
  })() : [];

  $: nodes = [...headerNodes, ...shortcutNodes, ...actionNodes, ...placeholderNodes, ...domainNodes, ...modelNodes, ...formNodes];

  // ─── MENU GEOMETRY ───
  // anchorCol/anchorRow now live up top, next to the scale/neededBox
  // calculation that depends on them — see RESPONSIVE SCALE section.
  let didDrag = false;

  $: nodePositions = COL && ROW ? nodes.map(n => {
    const base = hexCenter(anchorCol + n.col, n.lrow, anchorCol, anchorRow, COL, ROW);
    return { ...n, px: base.x, py: base.y };
  }) : [];

  const gradId = 'hexgrad_' + Math.random().toString(36).slice(2);
  const glowId = 'hexglow_' + Math.random().toString(36).slice(2);

  // ─── MODEL TOOLTIP ───
  // Not its own state at all — just a view onto the selection that
  // already exists. effectiveModel is "the model currently in effect":
  // for single-model domains that's immediate on category selection,
  // for multi-model domains it becomes non-null once a model row is
  // picked. Same value on mobile and desktop, no hover/hold needed.

  // ─── DRAGGABLE ───
  function draggable(node) {
    let dragActive = false;
    let baseAnchorCol = 0, baseAnchorRow = 0;
    let startClientX = 0, startClientY = 0;

    function onDown(e) {
      // Pan gesture only starts on row 0 (the header hexes), so a quick tap
      // elsewhere on a hexagon can't accidentally turn into a menu-drag.
      const targetNode = e.target.closest('[data-node-id]');
      const entry = targetNode && nodePositions.find(n => n.id === targetNode.getAttribute('data-node-id'));
      if (!entry || entry.lrow !== 0) return;
      dragActive = true; didDrag = false;
      baseAnchorCol = anchorCol; baseAnchorRow = anchorRow;
      startClientX = e.clientX; startClientY = e.clientY;
      window.addEventListener('pointermove', onMove, { passive: false });
      window.addEventListener('pointerup', onUp, { passive: false });
      window.addEventListener('pointercancel', onUp, { passive: false });
    }
    function onMove(e) {
      if (!dragActive) return;
      e.preventDefault();
      const dx = e.clientX - startClientX;
      const dy = e.clientY - startClientY;
      if (Math.abs(dx) > 5 || Math.abs(dy) > 5) didDrag = true;
      const c = COL, r = ROW;
      const baseX = baseAnchorCol * c;
      const baseY = baseAnchorRow * r;
      anchorCol = Math.max(0, Math.round((baseX + dx) / c));
      anchorRow = Math.max(0, Math.round((baseY + dy) / r));
    }
    function onUp(e) {
      dragActive = false;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      setTimeout(() => { didDrag = false; }, 80);
    }
    node.addEventListener('pointerdown', onDown, { passive: false });
    return { destroy() { node.removeEventListener('pointerdown', onDown); } };
  }

  onMount(() => {
    resizeObserver = new ResizeObserver(entries => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        applySize(width, height);
      }
    });
    resizeObserver.observe(rootEl);

    applySize(rootEl.clientWidth, rootEl.clientHeight);

    moveLightInterval = setInterval(moveLight, 8000);
    showMessage();
  });

  onDestroy(() => {
    releasePosition?.();
    if (resizeObserver) resizeObserver.disconnect();
    if (moveLightInterval) clearInterval(moveLightInterval);
    if (showMessageTimeout) clearTimeout(showMessageTimeout);
  });
</script>

<div class="hex-root" bind:this={rootEl}>
  <div bind:this={light} class="light"></div>
  <div bind:this={messageElement} class="message" class:off={tour}></div>

  <HexGrid hexes={bgHexes} radius={R} {scale} />

  <svg use:draggable class="hexmenu" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id={gradId} x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="#335bf4"/>
        <stop offset="100%" stop-color="#2ae9c9"/>
      </linearGradient>
      <filter id={glowId} x="-60%" y="-60%" width="220%" height="220%">
        <feGaussianBlur stdDeviation="4" result="blur"/>
        <feMerge>
          <feMergeNode in="blur"/>
          <feMergeNode in="SourceGraphic"/>
        </feMerge>
      </filter>
    </defs>

    <!-- Wires -->
    {#each nodePositions as node, i}
      {#if i > 0 && nodePositions[i-1].lrow === node.lrow}
        <line
          x1={nodePositions[i-1].px} y1={nodePositions[i-1].py}
          x2={node.px} y2={node.py}
          stroke="url(#{gradId})" stroke-width={1.5 * scale} opacity="0.3"
          style="pointer-events:none;"
        />
      {/if}
    {/each}

    <!-- Menu nodes -->
    {#each nodePositions as node}
      <g
        class:menu-locked={locked}
        data-node-id={node.id}
        style="
          pointer-events:{node.lock === 'closed' ? 'none' : 'all'};
          cursor:{node.lock === 'closed' ? 'default' : didDrag ? 'grabbing' : 'pointer'};
          opacity:{(node.lock === 'closed' || node.lock === 'app')
            ? 0.35
            : (node.dimmed && !node.selected && !tour?.lit.includes(node.id)) ? 0.22 : 1};
          transition: opacity 0.25s;
        "
        on:click={() => !didDrag && go(node.id)}
      >
        <path
          d={hexPath(node.px, node.py, R)}
          fill={node.formRow
            ? (node.done ? 'rgba(46,204,113,0.32)' : 'rgba(255,90,90,0.16)')
            : (node.selected ? 'rgba(51,91,244,0.38)' : '#111')}
          style="pointer-events:all;"
        />
        <path
          d={hexPath(node.px, node.py, R)}
          fill="none"
          stroke={node.formRow
            ? (node.done ? '#57e389' : '#ff6b6b')
            : (node.selected ? '#8fb0ff' : `url(#${gradId})`)}
          stroke-width={((node.formRow ? node.done : node.selected) ? 3 : 1.5) * scale}
          opacity={(node.formRow ? node.done : node.selected) ? 1 : 0.85}
          filter={(node.formRow ? node.done : node.selected) ? `url(#${glowId})` : 'none'}
          style="pointer-events:all;"
        >
          {#if !(node.formRow ? node.done : node.selected)}
            <animate attributeName="opacity" values="0.5;1;0.5" dur="2.8s" repeatCount="indefinite"/>
          {/if}
        </path>
        {#each node.label.split('\n') as line, li}
          {@const labelFont = fitLabelFont(node.label, HEX_W, FONT, MIN_LABEL_FONT)}
          <text
            x={node.px}
            y={node.py + (li - (node.label.split('\n').length - 1) / 2) * (labelFont + 3)}
            text-anchor="middle"
            dominant-baseline="middle"
            fill={node.formRow
              ? (node.done ? '#eafff0' : '#ffd6d6')
              : (node.selected ? '#e4ecff' : '#fff')}
            font-size={labelFont}
            font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"
            font-weight={(node.formRow ? node.done : node.selected) ? 700 : 600}
            letter-spacing="0.5"
            style="pointer-events:none; user-select:none;"
          >{line}</text>
        {/each}
      </g>
    {/each}
  </svg>

  {#if $appStore.menuWindow === 'anypay'}
    <Anypay
      options={ANYPAY_OPTIONS}
      available={anypayAvailable}
      selected={selAnypay}
      on:toggle={onAnypayToggle}
      on:close={closeMenuWindow}
    />
  {/if}

  {#if $appStore.menuWindow === 'details'}
    <Details
      schema={detailsSchema}
      values={detailsValues}
      action={selAction}
      on:update={onDetailsUpdate}
      on:close={closeMenuWindow}
    />
  {/if}

</div>

<style>
 .hex-root {
    position: relative;
    width: 100%;
    height: 100%;
}

  /* The hex background runs on to the display edge. */
  .hex-root::before {
    content: '';
    position: absolute;
    inset: var(--bleed);
    background: #2b2b2b;
  }

  .light {
    position: absolute;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    width: 15em;
    height: 15em;
    filter: blur(15px);
    background: linear-gradient(90deg, #335bf4 0%, #2ae9c9 100%);
    z-index: 1; /* behind HexGrid's .hex-grid (z-index:2) */
    will-change: transform;
    backface-visibility: hidden;
    pointer-events: none;
  }

  .message {
    position: absolute;
    width: 300px;
    font-size: 1.1em;
    color: grey;
    text-align: center;
    line-height: 1.4;
    opacity: 0;
    transition: opacity 5s ease-in-out;
    z-index: 15;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    -webkit-font-smoothing: antialiased;
    pointer-events: none;
  }

  /* It drifts above the hexes and would cross the ones the tour points at. */
  .message.off {
    display: none;
  }

  .hexmenu {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    z-index: 10;
    overflow: visible;
    /* The globe lies underneath: only the hexagons take events, the empty space lets them through. */
    pointer-events: none;
    touch-action: none;
    user-select: none;
    -webkit-user-select: none;
  }


  /* Locked: visible, but clearly not to be tapped. */
  .menu-locked {
    filter: grayscale(1) brightness(0.55);
    cursor: default !important;
  }
</style>
