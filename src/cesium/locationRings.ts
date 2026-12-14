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
  /** The Entity.id of the dot (the rings get `_outer` and `_inner` appended), for whoever picks them. */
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

export function createLocationRings(
  viewer: Cesium.Viewer,
  initial: LocationRingsState,
  { id, color }: LocationRingsStyle = {}
): LocationRingsHandle {
  const [outerColor, innerColor] = color ? [color, color].map((c) => Cesium.Color.fromCssColorString(c)) : [OUTER, INNER];
  const startTime = performance.now();
  const seconds = () => (performance.now() - startTime) / 1000;
  const pulse = (size: number, swing: number, delay: number) =>
    new Cesium.CallbackProperty(() => size + swing * Math.sin((2 * Math.PI * (seconds() - delay)) / 4), false);

  let state = initial;
  const position = new Cesium.ConstantPositionProperty(Cesium.Cartesian3.fromDegrees(initial.longitude, initial.latitude));
  const faded = (color: Cesium.Color, alpha: number) =>
    new Cesium.CallbackProperty(() => color.withAlpha(state.stale ? alpha * FADED : alpha), false);

  const ring = (suffix: string, color: Cesium.Color, pixelSize: Cesium.CallbackProperty) =>
    viewer.entities.add({
      id: id && `${id}${suffix}`,
      position,
      point: {
        pixelSize,
        color: faded(color, 0.04),
        outlineColor: faded(color, 0.7),
        outlineWidth: 2,
        heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
      },
    });

  const outer = ring('_outer', outerColor, pulse(22, 4, 0));
  const inner = ring('_inner', innerColor, pulse(13, 3, 0.7));
  const dot = viewer.entities.add({
    id,
    position,
    point: {
      pixelSize: 4,
      color: faded(Cesium.Color.WHITE, 0.85),
      heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
    },
    label: {
      text: new Cesium.CallbackProperty(() => state.label ?? '', false),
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

  return {
    update(next) {
      if (next.longitude !== state.longitude || next.latitude !== state.latitude) {
        position.setValue(Cesium.Cartesian3.fromDegrees(next.longitude, next.latitude));
      }
      state = next;
    },
    remove() {
      for (const entity of [outer, inner, dot]) viewer.entities.remove(entity);
    },
  };
}
