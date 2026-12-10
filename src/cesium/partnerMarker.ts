import * as Cesium from 'cesium';

/**
 * Marker for the other side of a match (rider or driver).
 *
 * One entity: a point plus a text label. It follows the partner's latest
 * position via update(), is drawn faded while that position is old
 * (`stale`), and is removed with remove(). Fully independent: owns its own
 * shape and colors, imports nothing from any other module in this folder.
 */

export interface PartnerMarkerState {
  longitude: number;
  latitude: number;
  /** Text next to the point, e.g. "Driver · 45 s ago". */
  label: string;
  /** True when the position is old: the marker is drawn faded. */
  stale: boolean;
}

export interface PartnerMarkerHandle {
  /** Move the marker / change its label or fade. */
  update(state: PartnerMarkerState): void;
  /** Remove the marker from the globe. */
  remove(): void;
}

const COLOR = Cesium.Color.fromCssColorString('#ffa94d');
const FADED_ALPHA = 0.45;

export function createPartnerMarker(
  viewer: Cesium.Viewer,
  initial: PartnerMarkerState
): PartnerMarkerHandle {
  const alpha = (stale: boolean) => (stale ? FADED_ALPHA : 1);

  const marker = viewer.entities.add({
    position: Cesium.Cartesian3.fromDegrees(initial.longitude, initial.latitude),
    point: {
      pixelSize: 16,
      color: COLOR.withAlpha(alpha(initial.stale)),
      outlineColor: Cesium.Color.WHITE.withAlpha(alpha(initial.stale)),
      outlineWidth: 2,
      heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
      disableDepthTestDistance: Number.POSITIVE_INFINITY
    },
    label: {
      text: initial.label,
      font: '14px sans-serif',
      fillColor: Cesium.Color.WHITE.withAlpha(alpha(initial.stale)),
      outlineColor: Cesium.Color.BLACK,
      outlineWidth: 3,
      style: Cesium.LabelStyle.FILL_AND_OUTLINE,
      pixelOffset: new Cesium.Cartesian2(0, -24),
      heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
      disableDepthTestDistance: Number.POSITIVE_INFINITY
    }
  });

  return {
    update(state) {
      marker.position = new Cesium.ConstantPositionProperty(
        Cesium.Cartesian3.fromDegrees(state.longitude, state.latitude)
      );
      const point = marker.point!;
      point.color = new Cesium.ConstantProperty(COLOR.withAlpha(alpha(state.stale)));
      point.outlineColor = new Cesium.ConstantProperty(Cesium.Color.WHITE.withAlpha(alpha(state.stale)));
      const label = marker.label!;
      label.text = new Cesium.ConstantProperty(state.label);
      label.fillColor = new Cesium.ConstantProperty(Cesium.Color.WHITE.withAlpha(alpha(state.stale)));
    },
    remove() {
      viewer.entities.remove(marker);
    }
  };
}
