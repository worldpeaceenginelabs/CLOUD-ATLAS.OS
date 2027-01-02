import * as Cesium from 'cesium';

/**
 * Location rings: the two pulsing rings with a white dot that mark where
 * somebody is — the device's own location, and in LIVE the other side's.
 *
 * The rings follow their position via update(), carry an optional label,
 * are drawn faded while the position is old (`stale`), and go with remove().
 * Fully independent: owns its own shapes and colors, imports nothing from
 * any other module in this folder.
 */

export interface LocationRingsState {
  longitude: number;
  latitude: number;
  /** A text under the rings, or null. */
  label: string | null;
  /** True when the position is old: the rings are drawn faded. */
  stale: boolean;
}

export interface LocationRingsStyle {
  /** The Entity.id of the dot, for whoever picks it. */
  id?: string;
  /** One color for both rings, in place of blue and orange. */
  color?: string;
}

export interface LocationRingsHandle {
  /** Move the rings, change their label or fade. */
  update(state: LocationRingsState): void;
  /** Remove the rings from the globe. */
  remove(): void;
}

const FADED = 0.45;
const OUTER = Cesium.Color.fromCssColorString('#4285F4');
const INNER = Cesium.Color.fromCssColorString('#FF6D00');
/** Width of a ring's line, pixels. */
const LINE = 2;
/** The widest the rings get, pixels: the area that picks the dot, and how far outside the globe's view they still show. */
const REACH = 26;

/**
 * `color` for CSS, made deeper: the globe's HDR picture shows a ring darker and fuller than its plain color, and the
 * circles of the page are to look the same.
 */
const deepen = (color: Cesium.Color, gamma: number, brightness: number, alpha: number) => {
  const channel = (value: number) => brightness * value ** gamma;
  return new Cesium.Color(channel(color.red), channel(color.green), channel(color.blue), alpha).toCssColorString();
};

/*
 * The rings pulse all the time, so they are not drawn by Cesium: that would draw the whole globe in every frame.
 * They are circles of the page above the globe, which the browser animates by itself; the white dot is one of them,
 * so that it stays on top. Cesium draws the label and holds the area that picks the dot, and each time the globe is
 * drawn the circles are put where that is.
 */
export function createLocationRings(
  viewer: Cesium.Viewer,
  initial: LocationRingsState,
  { id, color }: LocationRingsStyle = {}
): LocationRingsHandle {
  const { scene } = viewer;
  const [outerColor, innerColor] = color ? [color, color].map((c) => Cesium.Color.fromCssColorString(c)) : [OUTER, INNER];

  const root = document.createElement('div');
  root.style.cssText = 'position:absolute;left:0;top:0;pointer-events:none;display:none';

  /** One circle that grows and shrinks by `swing` pixels around `size`, once in four seconds, `delay` seconds late. */
  const ring = (ringColor: Cesium.Color, size: number, swing: number, delay: number) => {
    const width = size + 2 * LINE;
    const circle = document.createElement('div');
    circle.style.cssText =
      `position:absolute;box-sizing:border-box;border-radius:50%;width:${width}px;height:${width}px;` +
      `left:${-width / 2}px;top:${-width / 2}px;border:${LINE}px solid ${deepen(ringColor, 1.4, 0.83, 1)};` +
      `background:${deepen(ringColor, 2.2, 0.35, 0.5)}`;
    // The scale only: the browser does that without drawing the circle anew.
    circle.animate(
      [{ transform: `scale(${(width - swing) / width})` }, { transform: `scale(${(width + swing) / width})` }],
      { duration: 2000, delay: delay * 1000 - 1000, iterations: Infinity, direction: 'alternate', easing: 'cubic-bezier(0.37, 0, 0.63, 1)' }
    );
    root.append(circle);
  };
  ring(outerColor, 22, 4, 0);
  ring(innerColor, 13, 3, 0.7);
  const center = document.createElement('div');
  center.style.cssText = 'position:absolute;width:4px;height:4px;left:-2px;top:-2px;border-radius:50%;background:rgba(255,255,255,0.9)';
  root.append(center);

  let state = initial;
  let at = Cesium.Cartesian3.fromDegrees(initial.longitude, initial.latitude);
  const position = new Cesium.ConstantPositionProperty(at);
  const text = new Cesium.ConstantProperty();

  /** What the state says about the looks. */
  const dress = () => {
    root.style.opacity = String(state.stale ? FADED : 1);
    text.setValue(state.label ?? '');
  };
  dress();

  const dot = viewer.entities.add({
    id,
    position,
    point: {
      // Hardly visible: it makes the whole area of the rings pick the dot.
      pixelSize: REACH,
      color: Cesium.Color.WHITE.withAlpha(0.01),
      heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
    },
    label: {
      text,
      font: 'bold 13px sans-serif',
      fillColor: Cesium.Color.WHITE,
      outlineColor: Cesium.Color.BLACK,
      outlineWidth: 3,
      style: Cesium.LabelStyle.FILL_AND_OUTLINE,
      verticalOrigin: Cesium.VerticalOrigin.TOP,
      pixelOffset: new Cesium.Cartesian2(0, 14),
      heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
    },
  });

  const normal = new Cesium.Cartesian3();
  const toCamera = new Cesium.Cartesian3();
  const onScreen = new Cesium.Cartesian2();

  /** Puts the circles over the dot; hidden while it is on the far side of the globe or outside the view. */
  const place = () => {
    // On the near side: the camera is above the plane that touches the globe at this place.
    scene.globe.ellipsoid.geodeticSurfaceNormal(at, normal);
    Cesium.Cartesian3.subtract(scene.camera.positionWC, at, toCamera);
    const p = Cesium.Cartesian3.dot(normal, toCamera) > 0
      ? Cesium.SceneTransforms.worldToWindowCoordinates(scene, at, onScreen)
      : undefined;
    const { clientWidth, clientHeight } = scene.canvas;
    const shown = !!p && p.x > -REACH && p.y > -REACH && p.x < clientWidth + REACH && p.y < clientHeight + REACH;
    root.style.display = shown ? '' : 'none';
    if (shown) root.style.transform = `translate(${p.x}px, ${p.y}px)`;
  };
  scene.canvas.parentElement!.append(root);
  const stopPlacing = scene.postRender.addEventListener(place);

  return {
    update(next) {
      if (next.longitude !== state.longitude || next.latitude !== state.latitude) {
        at = Cesium.Cartesian3.fromDegrees(next.longitude, next.latitude);
        position.setValue(at);
      }
      state = next;
      dress();
    },
    remove() {
      stopPlacing();
      root.remove();
      viewer.entities.remove(dot);
    },
  };
}
