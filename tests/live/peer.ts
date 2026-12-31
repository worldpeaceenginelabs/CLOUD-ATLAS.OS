// One app instance for the LIVE tests: the real Orchestrator.svelte in jsdom, talking to the test relay.
// Reads commands (JSON lines) on stdin, writes the LiveRecord / workflow state (JSON lines) on stdout.
import 'fake-indexeddb/auto';
import { JSDOM } from 'jsdom';
import { createInterface } from 'node:readline';
import { readFileSync, writeFileSync } from 'node:fs';
import { serialize, deserialize } from 'node:v8';

const port = process.argv[2];
const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/', pretendToBeVisual: true });
const g = globalThis as any;
for (const key of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage']) {
  Object.defineProperty(g, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
Object.defineProperty(g, 'navigator', { value: dom.window.navigator, configurable: true });

// Svelte builds its events with the global CustomEvent, which must be jsdom's to be dispatched on jsdom elements.
// The WebSocket (Node's own) keeps Node's Event: it is only taken over after the sockets have been set up below.
const NativeWebSocket = g.WebSocket;
Object.defineProperty(g, 'CustomEvent', { value: (dom.window as any).CustomEvent, configurable: true, writable: true });
g.WebSocket = class extends NativeWebSocket {
  constructor(url: string) {
    super(`ws://127.0.0.1:${port}/${encodeURIComponent(url)}`);
    // Node reports a connect that failed with 'error' only; a browser closes the socket as well.
    this.addEventListener('error', () => {
      if (this.readyState === NativeWebSocket.CONNECTING) (this as any).onclose?.();
    });
  }
};

// A device position the test can set: none until a `position` command comes. The GPS is a watch
// (like the real one): every watcher gets the position at once, and again whenever the test moves the device.
let devicePos: { latitude: number; longitude: number } | null = null;
const watchers = new Map<number, (p: any) => void>();
let nextWatch = 1;
const fix = () => ({ coords: { latitude: devicePos!.latitude, longitude: devicePos!.longitude } });
const notifyWatchers = () => {
  if (devicePos) for (const ok of watchers.values()) ok(fix());
};
Object.defineProperty(dom.window.navigator, 'geolocation', {
  configurable: true,
  value: {
    watchPosition(ok: (p: any) => void) {
      const id = nextWatch++;
      watchers.set(id, ok);
      if (devicePos) ok(fix());
      return id;
    },
    clearWatch(id: number) {
      watchers.delete(id);
    },
  },
});

// The device clock: the test can move it (a device that slept), which makes the app drop the time it has.
const realNow = Date.now.bind(Date);
let deviceShiftMs = 0;
let timeDown = false;
Date.now = () => realNow() + deviceShiftMs;

// The three time services, answered with the real current time.
g.fetch = async (url: string) => {
  if (timeDown) return { ok: false, status: 503, text: async () => '' };
  const now = realNow() - Number(process.env.TIME_OFFSET_SECS ?? 0) * 1000;
  const iso = new Date(now).toISOString().replace('Z', '');
  const body = String(url).includes('1.1.1.1')
    ? `fl=1\nts=${(now / 1000).toFixed(3)}\n`
    : String(url).includes('timeapi.io')
      ? JSON.stringify({ dateTime: iso })
      : JSON.stringify({ timestamp: Math.floor(now / 1000) });
  return { ok: true, status: 200, text: async () => body };
};

const log = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n');
console.log = () => {};
console.warn = (...args: unknown[]) => log({ warn: args.map(String).join(' ') });

// ─── what survives a reload: the disk, and the device around the page ───
const request = <T>(r: IDBRequest<T>) =>
  new Promise<T>((ok, no) => {
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });

async function dumpDatabases() {
  const dbs = [];
  for (const { name, version } of await indexedDB.databases()) {
    const db = await request(indexedDB.open(name!));
    const stores = [];
    for (const storeName of Array.from(db.objectStoreNames)) {
      const store = db.transaction(storeName).objectStore(storeName);
      const indexes = Array.from(store.indexNames).map((n) => {
        const { keyPath, unique, multiEntry } = store.index(n);
        return { name: n, keyPath, unique, multiEntry };
      });
      const { keyPath, autoIncrement } = store;
      const [keys, values] = await Promise.all([request(store.getAllKeys()), request(store.getAll())]);
      stores.push({ name: storeName, keyPath, autoIncrement, indexes, keys, values });
    }
    db.close();
    dbs.push({ name: name!, version: version!, stores });
  }
  return dbs;
}

async function loadDatabases(dbs: Awaited<ReturnType<typeof dumpDatabases>>) {
  for (const { name, version, stores } of dbs) {
    const open = indexedDB.open(name, version);
    open.onupgradeneeded = () => {
      for (const s of stores) {
        const store = open.result.createObjectStore(s.name, { keyPath: s.keyPath, autoIncrement: s.autoIncrement });
        for (const i of s.indexes) store.createIndex(i.name, i.keyPath, i);
        s.values.forEach((value, k) => (s.keyPath ? store.put(value) : store.put(value, s.keys[k])));
      }
    };
    (await request(open)).close();
  }
}

let timings: Record<string, number> = {};
const before = process.env.STATE_FILE ? deserialize(readFileSync(process.env.STATE_FILE)) : null;
if (before) {
  await loadDatabases(before.databases);
  ({ devicePos, timings, timeDown, deviceShiftMs } = before);
}

const { default: Orchestrator } = await import('../../src/Orchestrator.svelte');
const { appStore, requestSubmit, requestDelete, requestMission, receivePastedLink } = await import('../../src/orchestrator/appStore');
const { setLiveTimings } = await import('../../src/live/liveTimings');
const { devicePosition } = await import('../../src/cesium/location');
const { loadDeviceMemos, remember } = await import('../../src/orchestrator/deviceStore');
// What the device remembers is loaded as at the start of the app. The driver's vehicle: without a plate there is nothing to confirm.
await loadDeviceMemos();
remember('vehicleDetails.motorbike', { plate: 'ABC 123', color: 'red' });
// The open menu form holds the position watch, as in the app.
devicePosition.retain();
setLiveTimings(timings);

new (Orchestrator as any)({ target: dom.window.document.body, props: {} });
// What the person sees and taps, mounted as OverlayLayer.svelte does: the LiveView while there is a ride, and the notices.
const { default: LiveOverlay } = await import('../../src/live/LiveOverlay.svelte');
const { default: Notices } = await import('../../src/Notices.svelte');
new (Notices as any)({ target: dom.window.document.body });
let liveView: any = null;
appStore.subscribe((s: any) => {
  const shown = !!(s.live || s.liveStart);
  if (shown && !liveView) liveView = new (LiveOverlay as any)({ target: dom.window.document.body });
  else if (!shown && liveView) (liveView.$destroy(), (liveView = null));
});

let last = '';
appStore.subscribe((s: any) => {
  const view = JSON.stringify({ live: s.live, liveStart: s.liveStart, submitting: s.submitting, inFlight: s.inFlight, lastError: s.lastError, missions: Object.keys(s.missions ?? {}).length, missionIds: Object.keys(s.missions ?? {}), listingIds: Object.keys(s.listings ?? {}), deleting: s.deleting, rows: s.listingView?.rows.map((r: any) => r.id) ?? null, opened: s.openRequest?.record.id ?? null, openNonce: s.openRequest?.nonce ?? 0, links: Object.values(s.missions ?? {}).map((m: any) => `/mission/${m.author}/${m.dTag}/${m.uid}`) });
  if (view !== last) {
    last = view;
    log({ state: JSON.parse(view) });
  }
});

const click = (label: string | null) => {
  const buttons = [...dom.window.document.querySelectorAll('button')] as HTMLButtonElement[];
  const button = label === null ? buttons.find((b) => b.classList.contains('danger')) : buttons.find((b) => b.textContent?.trim() === label);
  button?.click();
  log({ clicked: label ?? 'cancel', found: !!button });
};

const rl = createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  const cmd = JSON.parse(line);
  if (cmd.cmd === 'submit') {
    // A device that has not been moved by the test stands where its form says.
    const location = JSON.parse(cmd.payload.content).location;
    devicePos ??= location?.from ?? location?.point ?? null;
    notifyWatchers();
    requestSubmit(cmd.payload, cmd.action);
  }
  if (cmd.cmd === 'click') click(cmd.label);
  if (cmd.cmd === 'screen') {
    // What the person sees: the LiveView's text and whether the pill is there.
    const find = (selector: string) => dom.window.document.querySelector(selector)?.textContent?.replace(/\s+/g, ' ').trim() ?? null;
    log({ screen: { view: find('.live-overlay'), pill: find('.orchestrator-status') } });
  }
  if (cmd.cmd === 'missionSubmit') requestMission(cmd.value);
  if (cmd.cmd === 'delete') requestDelete(cmd.id, cmd.kind);
  // A link as About takes it.
  if (cmd.cmd === 'link') receivePastedLink(cmd.path);
  if (cmd.cmd === 'position') {
    devicePos = cmd.value;
    notifyWatchers();
  }
  if (cmd.cmd === 'timings') setLiveTimings((timings = { ...timings, ...cmd.values }));
  if (cmd.cmd === 'time') {
    timeDown = cmd.down;
    if (cmd.down) deviceShiftMs += 3_600_000;
    log({ timeDown });
  }
  if (cmd.cmd === 'reload') {
    // The page goes away: this process ends, and a new one starts with what is on disk.
    const databases = await dumpDatabases();
    // A device that does not have these records (any more): the key and everything else stays.
    for (const db of databases) for (const store of db.stores) if (cmd.forget?.includes(store.name)) (store.keys = []), (store.values = []);
    writeFileSync(cmd.file, serialize({ databases, devicePos, timings, timeDown, deviceShiftMs }));
    process.exit(0);
  }
  if (cmd.cmd === 'submitAgain') requestSubmit(cmd.payload, cmd.action);
  if (cmd.cmd === 'exit') process.exit(0);
});

if (before) log({ reloaded: true });
setTimeout(() => log({ ready: true }), 500);
