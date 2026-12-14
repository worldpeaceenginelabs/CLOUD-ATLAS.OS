import * as Cesium from 'cesium';

/**
 * Markers of a LIVE ride: a 3D car or motorbike for the driver, a flat person
 * with a "Here" bubble for the rider.
 *
 * A marker follows its position via update(), a vehicle turns into the
 * direction it has moved, both are drawn faded while the position is old
 * (`stale`), and go with remove(). Fully independent: owns its own shapes and
 * colors, imports nothing from any other module in this folder.
 */

export type LiveMarkerKind = 'car' | 'motorbike' | 'person';

export interface LiveMarkerState {
  /** Fixed for the life of the marker. */
  kind: LiveMarkerKind;
  longitude: number;
  latitude: number;
  /** True when the position is old: the marker is drawn faded. */
  stale: boolean;
}

export interface LiveMarkerHandle {
  /** Move the marker / change its fade. */
  update(state: LiveMarkerState): void;
  /** Remove the marker from the globe. */
  remove(): void;
}

const FADED_ALPHA = 0.45;
/** The least size of a vehicle on screen, in pixels: at its real size it could not be seen from far up. */
const VEHICLE_PIXELS: Record<'car' | 'motorbike', number> = { car: 56, motorbike: 72 };
/** A vehicle turns only after it has moved this far: less is the GPS wavering while it stands. */
const TURN_AFTER_METERS = 15;

const PERSON_IMAGE = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="112" height="152" viewBox="0 0 56 76">' +
    '<path d="M8 2h40a6 6 0 0 1 6 6v14a6 6 0 0 1-6 6H34l-6 8-6-8H8a6 6 0 0 1-6-6V8a6 6 0 0 1 6-6z" fill="#1e9e4a" stroke="white" stroke-width="2"/>' +
    '<text x="28" y="21" text-anchor="middle" font-family="sans-serif" font-size="16" font-weight="bold" fill="white">Here</text>' +
    '<g fill="#8a8f98" stroke="white" stroke-width="2"><circle cx="28" cy="47" r="8"/><path d="M13 74a15 17 0 0 1 30 0z"/></g>' +
    '</svg>'
)}`;

/** The bearing from one point to another, clockwise from north, in radians. */
function bearing(from: Cesium.Cartographic, to: Cesium.Cartographic): number {
  const dLon = to.longitude - from.longitude;
  return Math.atan2(
    Math.sin(dLon) * Math.cos(to.latitude),
    Math.cos(from.latitude) * Math.sin(to.latitude) - Math.sin(from.latitude) * Math.cos(to.latitude) * Math.cos(dLon)
  );
}

export function createLiveMarker(viewer: Cesium.Viewer, initial: LiveMarkerState): LiveMarkerHandle {
  const position = (s: LiveMarkerState) => Cesium.Cartesian3.fromDegrees(s.longitude, s.latitude);
  const tint = (stale: boolean) => Cesium.Color.WHITE.withAlpha(stale ? FADED_ALPHA : 1);

  // The models' front points east at heading 0.
  const orientation = (at: Cesium.Cartesian3, toward: number) =>
    Cesium.Transforms.headingPitchRollQuaternion(at, new Cesium.HeadingPitchRoll(toward - Cesium.Math.PI_OVER_TWO, 0, 0));

  /** Where the direction was last taken from, and the direction itself (north until the first move). */
  let anchor = position(initial);
  let heading = 0;

  const marker = viewer.entities.add(
    initial.kind === 'person'
      ? {
          position: anchor,
          billboard: {
            image: PERSON_IMAGE,
            width: 56,
            height: 76,
            color: tint(initial.stale),
            verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
            heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          },
        }
      : {
          position: anchor,
          orientation: orientation(anchor, heading),
          model: {
            uri: `${import.meta.env.BASE_URL}models/${initial.kind}.glb`,
            minimumPixelSize: VEHICLE_PIXELS[initial.kind],
            color: tint(initial.stale),
            heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
          },
        }
  );

  return {
    update(state) {
      const at = position(state);
      marker.position = new Cesium.ConstantPositionProperty(at);

      if (marker.billboard) marker.billboard.color = new Cesium.ConstantProperty(tint(state.stale));
      if (!marker.model) return;

      if (Cesium.Cartesian3.distance(anchor, at) >= TURN_AFTER_METERS) {
        heading = bearing(Cesium.Cartographic.fromCartesian(anchor), Cesium.Cartographic.fromCartesian(at));
        anchor = at;
      }
      marker.orientation = new Cesium.ConstantProperty(orientation(at, heading));
      marker.model.color = new Cesium.ConstantProperty(tint(state.stale));
    },
    remove() {
      viewer.entities.remove(marker);
    },
  };
}
