// One app instance for the LIVE tests: the real Orchestrator.svelte in jsdom, talking to the test relay.
// Reads commands (JSON lines) on stdin, writes the LiveRecord / workflow state (JSON lines) on stdout.
import 'fake-indexeddb/auto';
import { JSDOM } from 'jsdom';
import { createInterface } from 'node:readline';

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

const { default: Orchestrator } = await import('../../src/Orchestrator.svelte');
const { appStore } = await import('../../src/orchestrator/appStore');
const { setLiveTimings } = await import('../../src/live/liveTimings');
const { devicePosition } = await import('../../src/cesium/location');
// The open menu form holds the position watch, as in the app.
devicePosition.retain();

let component = new (Orchestrator as any)({ target: dom.window.document.body, props: {} });

let last = '';
appStore.subscribe((s: any) => {
  const view = JSON.stringify({ live: s.live, inFlight: s.inFlight, lastError: s.lastError, missions: Object.keys(s.missions ?? {}).length });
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
rl.on('line', (line) => {
  const cmd = JSON.parse(line);
  if (cmd.cmd === 'submit') {
    // A device that has not been moved by the test stands where its form says.
    const location = JSON.parse(cmd.payload.content).location;
    devicePos ??= location?.from ?? location?.point ?? null;
    notifyWatchers();
    component.$set({ submit: { payload: cmd.payload, action: cmd.action } });
  }
  if (cmd.cmd === 'click') click(cmd.label);
  if (cmd.cmd === 'missionSubmit') component.$set({ missionSubmit: cmd.value });
  if (cmd.cmd === 'position') {
    devicePos = cmd.value;
    notifyWatchers();
  }
  if (cmd.cmd === 'timings') setLiveTimings(cmd.values);
  if (cmd.cmd === 'time') {
    timeDown = cmd.down;
    if (cmd.down) deviceShiftMs += 3_600_000;
    log({ timeDown });
  }
  if (cmd.cmd === 'reload') {
    // The page goes away and comes back: only what is on disk (the IndexedDB) survives.
    component.$destroy();
    appStore.update((s: any) => ({ ...s, live: null, inFlight: false, lastError: null }));
    component = new (Orchestrator as any)({ target: dom.window.document.body, props: {} });
    log({ reloaded: true });
  }
  if (cmd.cmd === 'submitAgain') component.$set({ submit: { payload: cmd.payload, action: cmd.action } });
  if (cmd.cmd === 'exit') process.exit(0);
});

setTimeout(() => log({ ready: true }), 500);
