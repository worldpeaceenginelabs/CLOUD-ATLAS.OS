import * as Cesium from 'cesium';

/**
 * Markers of a LIVE ride: one for yourself, one for the other side.
 *
 * Each marker is a small round badge with a symbol, a car for the driver
 * and a person for the rider, plus a text label. It follows its position via
 * update(), is drawn faded while that position is old (`stale`), and is
 * removed with remove(). Fully independent: owns its own shapes and colors,
 * imports nothing from any other module in this folder.
 */

export type LiveMarkerKind = 'car' | 'person';

export interface LiveMarkerState {
  /** Which symbol: a car (driver) or a person (rider). Fixed for the life of the marker. */
  kind: LiveMarkerKind;
  /** True for the marker of this device's own user; drawn in another color than the other side's. */
  own: boolean;
  longitude: number;
  latitude: number;
  /** Text under the symbol, e.g. "Driver". Read once, when the marker is created: it is never redrawn afterwards. */
  label: string;
  /** True when the position is old: the marker is drawn faded. */
  stale: boolean;
}

export interface LiveMarkerHandle {
  /** Move the marker / change its fade. The label stays as it was created. */
  update(state: LiveMarkerState): void;
  /** Remove the marker from the globe. */
  remove(): void;
}

const COLORS = { own: '#2f6df6', other: '#ff8a1f' };
const FADED_ALPHA = 0.45;
const SIZE_PX = 44;

const SYMBOLS: Record<LiveMarkerKind, string> = {
  car:
    '<path d="M15 22l3-7h12l3 7z"/><rect x="9" y="22" width="30" height="9" rx="3"/>' +
    '<circle cx="16" cy="32" r="3.5" stroke="BADGE" stroke-width="2"/>' +
    '<circle cx="32" cy="32" r="3.5" stroke="BADGE" stroke-width="2"/>',
  person: '<circle cx="24" cy="17" r="6"/><path d="M12 37a12 12 0 0 1 24 0z"/>'
};

const imageCache = new Map<string, string>();

/** The badge as an image: a colored circle with a white symbol. Cached per kind and color. */
function badgeImage(kind: LiveMarkerKind, own: boolean): string {
  const key = `${kind}|${own}`;
  let url = imageCache.get(key);

  if (!url) {
    const color = own ? COLORS.own : COLORS.other;
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 48 48">` +
      `<circle cx="24" cy="24" r="22" fill="${color}" stroke="white" stroke-width="2"/>` +
      `<g fill="white">${SYMBOLS[kind].replace(/BADGE/g, color)}</g></svg>`;
    url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    imageCache.set(key, url);
  }

  return url;
}

export function createLiveMarker(viewer: Cesium.Viewer, initial: LiveMarkerState): LiveMarkerHandle {
  const alpha = (stale: boolean) => (stale ? FADED_ALPHA : 1);

  const marker = viewer.entities.add({
    position: Cesium.Cartesian3.fromDegrees(initial.longitude, initial.latitude),
    billboard: {
      image: badgeImage(initial.kind, initial.own),
      width: SIZE_PX,
      height: SIZE_PX,
      color: Cesium.Color.WHITE.withAlpha(alpha(initial.stale)),
      verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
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
      verticalOrigin: Cesium.VerticalOrigin.TOP,
      pixelOffset: new Cesium.Cartesian2(0, 4),
      heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
      disableDepthTestDistance: Number.POSITIVE_INFINITY
    }
  });

  return {
    update(state) {
      marker.position = new Cesium.ConstantPositionProperty(
        Cesium.Cartesian3.fromDegrees(state.longitude, state.latitude)
      );
      marker.billboard!.color = new Cesium.ConstantProperty(Cesium.Color.WHITE.withAlpha(alpha(state.stale)));
      marker.label!.fillColor = new Cesium.ConstantProperty(Cesium.Color.WHITE.withAlpha(alpha(state.stale)));
    },
    remove() {
      viewer.entities.remove(marker);
    }
  };
}
