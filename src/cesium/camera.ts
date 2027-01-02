import * as Cesium from 'cesium';

/**
 * Camera helpers.
 *
 * Every function takes the Cesium.Viewer explicitly instead of relying on
 * module-level state, so this file has no notion of "the current viewer"
 * and can be used with any number of viewer instances.
 */

export interface FlyToTarget {
  longitude: number;
  latitude: number;
  /** Meters above the ellipsoid. Defaults to 1000. */
  height?: number;
  /** Radians. Defaults to facing north (0). */
  heading?: number;
  /** Radians. Defaults to looking straight down (-90deg). */
  pitch?: number;
  /** Radians. Defaults to 0. */
  roll?: number;
}

export interface CameraState {
  longitude: number;
  latitude: number;
  height: number;
  heading: number;
  pitch: number;
  roll: number;
}

function toOrientation(target: FlyToTarget): {
  heading: number;
  pitch: number;
  roll: number;
} {
  return {
    heading: target.heading ?? 0,
    pitch: target.pitch ?? Cesium.Math.toRadians(-90),
    roll: target.roll ?? 0
  };
}

/** Animate the camera to a target position. Returns a promise that resolves on completion. */
export function flyTo(
  viewer: Cesium.Viewer,
  target: FlyToTarget,
  options: { duration?: number } = {}
): Promise<void> {
  return new Promise((resolve) => {
    viewer.camera.flyTo({
      destination: Cesium.Cartesian3.fromDegrees(
        target.longitude,
        target.latitude,
        target.height ?? 1000
      ),
      orientation: toOrientation(target),
      duration: options.duration,
      complete: () => resolve(),
      cancel: () => resolve()
    });
  });
}

/**
 * While locked the camera looks straight down with north up, and neither finger nor mouse can turn or tilt it.
 * Moving and zooming stay free.
 */
export function lockNorthUp(viewer: Cesium.Viewer, locked: boolean): void {
  const controller = viewer.scene.screenSpaceCameraController;
  controller.enableTilt = !locked;
  controller.enableLook = !locked;
  if (locked) viewer.camera.setView({ orientation: toOrientation({ longitude: 0, latitude: 0 }) });
}

/** Read the camera's current position/orientation as plain numbers. */
export function getCameraState(viewer: Cesium.Viewer): CameraState {
  const carto = viewer.camera.positionCartographic;
  return {
    longitude: Cesium.Math.toDegrees(carto.longitude),
    latitude: Cesium.Math.toDegrees(carto.latitude),
    height: carto.height,
    heading: viewer.camera.heading,
    pitch: viewer.camera.pitch,
    roll: viewer.camera.roll
  };
}

/** Fly the camera so that the given rectangle (degrees) fills the view. */
export function flyToRectangle(
  viewer: Cesium.Viewer,
  rectangle: { west: number; south: number; east: number; north: number },
  options: { duration?: number } = {}
): Promise<void> {
  return new Promise((resolve) => {
    viewer.camera.flyTo({
      destination: Cesium.Rectangle.fromDegrees(
        rectangle.west,
        rectangle.south,
        rectangle.east,
        rectangle.north
      ),
      duration: options.duration,
      complete: () => resolve(),
      cancel: () => resolve()
    });
  });
}

/** How long the height stays up after the last zoom. */
const HEIGHT_SHOWN_MS = 3000;

function formatHeight(meters: number): string {
  const m = Math.round(meters);
  if (m < 1000) return `${m} m`;
  const km = m / 1000;
  return `${km < 10 ? km.toFixed(1) : Math.round(km).toLocaleString('en-US')} km`;
}

/**
 * Tells the camera's height while the person zooms with the mouse wheel or two fingers: on every zoom and every
 * change that follows it, and null once nothing zoomed for a while. Returns the function that stops it.
 */
export function watchZoom(viewer: Cesium.Viewer, show: (height: string | null) => void): () => void {
  const container = viewer.container;
  let shown: string | null = null;
  let hide: ReturnType<typeof setTimeout> | undefined;
  let fingerDistance = 0;
  let fingerY = 0;

  function zoomed(): void {
    clearTimeout(hide);
    hide = setTimeout(() => {
      shown = null;
      show(null);
    }, HEIGHT_SHOWN_MS);
    shown = formatHeight(viewer.camera.positionCartographic.height);
    show(shown);
  }

  function onTouch(event: Event): void {
    const { touches } = event as TouchEvent;
    if (touches.length !== 2) return;

    const distance = Math.hypot(touches[1].clientX - touches[0].clientX, touches[1].clientY - touches[0].clientY);
    const y = (touches[0].clientY + touches[1].clientY) / 2;
    // Fingers that move apart or together zoom; side by side up or down they tilt (touchTiltHandler.ts).
    if (event.type === 'touchmove' && Math.abs(distance - fingerDistance) > Math.abs(y - fingerY)) zoomed();

    fingerDistance = distance;
    fingerY = y;
  }

  container.addEventListener('wheel', zoomed, { passive: true });
  container.addEventListener('touchstart', onTouch, { passive: true });
  container.addEventListener('touchmove', onTouch, { passive: true });

  // The camera keeps moving after the wheel or the fingers stopped.
  const stopFollowing = viewer.scene.postRender.addEventListener(() => {
    if (shown !== null && formatHeight(viewer.camera.positionCartographic.height) !== shown) zoomed();
  });

  return () => {
    clearTimeout(hide);
    container.removeEventListener('wheel', zoomed);
    container.removeEventListener('touchstart', onTouch);
    container.removeEventListener('touchmove', onTouch);
    if (!viewer.isDestroyed()) stopFollowing();
  };
}
