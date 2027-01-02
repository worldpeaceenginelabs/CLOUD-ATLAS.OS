import * as Cesium from 'cesium';
import {
  setupTouchTiltHandler,
  destroyTouchTiltHandler,
} from './touchTiltHandler';

/**
 * The single place that knows how to build (and tear down) a Cesium
 * Viewer. Everything about "what does the viewer look like" belongs
 * here, not in Cesium.svelte.
 *
 * Different applications can provide different viewer implementations
 * (viewerMinimal.ts, viewerSatellite.ts, ...) without touching the
 * Svelte component.
 */

export interface CreateViewerOptions extends Cesium.Viewer.ConstructorOptions {
  /** Optional Cesium Ion access token. */
  ionAccessToken?: string;
}

const DEFAULT_VIEWER_OPTIONS: Cesium.Viewer.ConstructorOptions = {
  animation: false,
  fullscreenButton: false,
  vrButton: false,
  geocoder: false,
  homeButton: false,
  infoBox: false,
  selectionIndicator: false,
  timeline: false,
  navigationHelpButton: false,
  shouldAnimate: true,
  // The globe is drawn only when something changed, not in every frame: drawing costs battery.
  requestRenderMode: true,
  // Without a change it is drawn once a minute, which moves the day and night shadow on.
  maximumRenderTimeChange: 60,
  skyBox: false,
  sceneModePicker: false,
  baseLayerPicker: false,

  contextOptions: {
    webgl: {
      alpha: true,
    },
  },
};

/**
 * The viewer most recently created by createViewer() and not yet
 * destroyed. This is not a new registry: viewer.ts already declares
 * itself "the single place that knows how to build (and tear down) a
 * Cesium Viewer" — tracking what it built is that same responsibility,
 * kept entirely inside this file. Cesium.svelte is unaffected: it keeps
 * calling createViewer()/destroyViewer() exactly as before and never
 * touches this. Only cesium/api.ts reads it, via getActiveViewer().
 */
let activeViewer: Cesium.Viewer | undefined;
let globeReadyPromise: Promise<void> | undefined;

export function createViewer(
  container: Element | string,
  options: CreateViewerOptions = {}
): Cesium.Viewer {
  configureIon(options);

  const { ionAccessToken, ...viewerOptions } = options;

  const viewer = new Cesium.Viewer(container, {
    ...DEFAULT_VIEWER_OPTIONS,
    ...viewerOptions,

    // Disable the Cesium Ion base map completely
    baseLayer: false,
  });

  viewer.screenSpaceEventHandler.removeInputAction(
      Cesium.ScreenSpaceEventType.LEFT_DOUBLE_CLICK
  );

  setupTouchTiltHandler(viewer);
  viewer.scene.screenSpaceCameraController.zoomFactor = 10.0;

  viewer.camera.setView({
    destination: Cesium.Cartesian3.fromDegrees(0, 0, 10000000),
  });

  configureImagery(viewer);

  globeReadyPromise = new Promise((resolve) => {
    let loadingStarted = false;

    const removeListener =
      viewer.scene.globe.tileLoadProgressEvent.addEventListener(
        (queuedTiles) => {
          if (queuedTiles > 0) {
            loadingStarted = true;
            return;
          }

          if (loadingStarted) {
            removeListener();
            resolve();
          }
        }
      );
  });

  configureScene(viewer);
  configureGlobe(viewer);
  configureRendering(viewer);

  activeViewer = viewer;

  return viewer;
}

export function destroyViewer(viewer: Cesium.Viewer): void {
  destroyTouchTiltHandler();

  if (!viewer.isDestroyed()) {
    viewer.destroy();
  }
  if (activeViewer === viewer) {
    activeViewer = undefined;
    globeReadyPromise = undefined;
  }
}

/** The current viewer, if createViewer() has been called and it hasn't been destroyed since. Used internally by cesium/api.ts. */
export function getActiveViewer(): Cesium.Viewer | undefined {
  return activeViewer;
}

export function waitForGlobeLoaded(): Promise<void> {
  return globeReadyPromise ?? Promise.resolve();
}

/* -------------------------------------------------------------------------- */
/* Configuration                                                              */
/* -------------------------------------------------------------------------- */

function configureIon(options: CreateViewerOptions): void {
  const token = options.ionAccessToken || import.meta.env.VITE_ION_ACCESS_TOKEN;

  if (token) {
    Cesium.Ion.defaultAccessToken = token;
  }
}

/**
 * Imagery: NASA Blue Marble (offline, public/textures/blue-marble-*.jpg) from far away,
 * OpenStreetMap once the camera gets close. OSM fades in between
 * OSM_FADE_START_HEIGHT and OSM_FADE_END_HEIGHT (meters). While the
 * layer is fully transparent it is hidden, so no OSM tiles are requested
 * at app start.
 */
const OSM_FADE_START_HEIGHT = 3_000_000; // above: Blue Marble only
const OSM_FADE_END_HEIGHT = 80_000; // below: OSM only

// Time constant (seconds) of the alpha smoothing. The OSM alpha eases
// towards its height-based target instead of following it instantly, so
// fast mouse-wheel zooms don't produce a visible jump. Smaller = more
// direct, larger = softer but laggier. 0 disables smoothing.
const OSM_FADE_SMOOTHING_SECONDS = 0.3;

// Blue Marble variants, largest first. A variant is only tried if the GPU's
// maximum texture size can hold it; if loading fails (missing file, decode
// error) the next smaller one is tried, so the globe never stays empty.
const BLUE_MARBLE_VARIANTS = [
  { width: 2048, file: 'blue-marble-2048.jpg' },
  { width: 1024, file: 'blue-marble-1024.jpg' },
];

async function loadBlueMarbleProvider(): Promise<Cesium.SingleTileImageryProvider> {
  // Cesium exports ContextLimits without declaring it in its types.
  const { ContextLimits } = Cesium as unknown as { ContextLimits?: { maximumTextureSize: number } };
  const maxTextureSize = ContextLimits?.maximumTextureSize ?? 2048;
  const credit = new Cesium.Credit(
    '<a href="https://visibleearth.nasa.gov/" target="_blank" rel="noopener">NASA Visible Earth</a>',
    true
  );

  // Smallest variant is always allowed as a last resort.
  const candidates = BLUE_MARBLE_VARIANTS.filter(
    (v, i) => v.width <= maxTextureSize || i === BLUE_MARBLE_VARIANTS.length - 1
  );

  let lastError: unknown;
  for (const { file } of candidates) {
    try {
      return await Cesium.SingleTileImageryProvider.fromUrl(
        `${import.meta.env.BASE_URL}textures/${file}`,
        { credit }
      );
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

function configureImagery(viewer: Cesium.Viewer): void {
  const layers = viewer.imageryLayers;

  // Base: NASA Blue Marble (offline, public/textures/). Added at index 0
  // so it always stays below OSM, even though it resolves asynchronously.
  layers.add(
    Cesium.ImageryLayer.fromProviderAsync(loadBlueMarbleProvider()),
    0
  );

  // Top: OpenStreetMap
  const osmLayer = layers.addImageryProvider(
    new Cesium.OpenStreetMapImageryProvider({
      url: 'https://tile.openstreetmap.org/',
      // OSM serves no tiles beyond level 19; deeper zoom stretches the last one.
      maximumLevel: 19,
      credit: new Cesium.Credit(
        '<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap contributors</a>',
        true
      ),
    })
  );

  // Height-based target alpha. Logarithmic interpolation: zooming is
  // exponential, so the blend feels even across the whole range instead
  // of front-loaded.
  const computeTargetAlpha = (): number => {
    const height = viewer.camera.positionCartographic.height;
    return Cesium.Math.clamp(
      Math.log(OSM_FADE_START_HEIGHT / height) /
        Math.log(OSM_FADE_START_HEIGHT / OSM_FADE_END_HEIGHT),
      0,
      1
    );
  };

  const applyAlpha = (alpha: number) => {
    osmLayer.alpha = alpha;
    osmLayer.show = alpha > 0.001;
  };

  // Start without smoothing so the first frame is already correct.
  let currentAlpha = computeTargetAlpha();
  applyAlpha(currentAlpha);

  // Ease the real alpha towards the target every frame (time-based, so
  // it behaves the same at 60 and 120 Hz).
  let lastTime = performance.now();
  viewer.scene.preRender.addEventListener(() => {
    const now = performance.now();
    const dt = Math.min((now - lastTime) / 1000, 0.1);
    lastTime = now;

    const target = computeTargetAlpha();
    if (currentAlpha === target) return;

    if (OSM_FADE_SMOOTHING_SECONDS <= 0) {
      currentAlpha = target;
    } else {
      currentAlpha +=
        (target - currentAlpha) * (1 - Math.exp(-dt / OSM_FADE_SMOOTHING_SECONDS));
      if (Math.abs(target - currentAlpha) < 0.001) currentAlpha = target;
    }

    applyAlpha(currentAlpha);
    // Still fading: the next frame has to be drawn too.
    if (currentAlpha !== target) viewer.scene.requestRender();
  });
}

function configureScene(viewer: Cesium.Viewer): void {
  const { scene } = viewer;

  // Transparent canvas (lets the HTML background show through)
  scene.backgroundColor = Cesium.Color.TRANSPARENT;

  // Disable sky rendering
  scene.skyAtmosphere.show = false;
}

function configureGlobe(viewer: Cesium.Viewer): void {
  const { globe } = viewer.scene;

  globe.baseColor = Cesium.Color.fromCssColorString('#17181b');
  globe.enableLighting = true;
  globe.atmosphereLightIntensity = 20.0;
}

function configureRendering(viewer: Cesium.Viewer): void {
  viewer.scene.highDynamicRange = true;
  // Cesium draws by itself when the camera moves or tiles and imagery arrive, but not for a changed entity.
  viewer.entities.collectionChanged.addEventListener(() => viewer.scene.requestRender());
}
