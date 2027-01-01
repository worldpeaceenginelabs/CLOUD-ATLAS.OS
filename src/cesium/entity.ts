import * as Cesium from 'cesium';

/**
 * Pins: a point or the rectangle of an area, in the colour of what it stands for. The looks live here, so the
 * components that place them need no Cesium.
 */

/** What a pin stands for. `chosen`: the location chosen in the menu. */
export type PinLook = 'ownMission' | 'foreignMission' | 'ownListing' | 'foreignListing' | 'chosen';

/** Where a pin is drawn: a point, or an area. */
export type PinPlace = { latitude: number; longitude: number } | { west: number; south: number; east: number; north: number };

const LOOKS: Record<PinLook, { color: string; size: number; outline: number }> = {
  ownMission: { color: '#22c55e', size: 12, outline: 1 },
  foreignMission: { color: '#ef4444', size: 12, outline: 1 },
  ownListing: { color: '#15803d', size: 10, outline: 1 },
  foreignListing: { color: '#22c55e', size: 10, outline: 1 },
  // As the picker shows it (pickLocation.ts).
  chosen: { color: '#00ffff', size: 12, outline: 2 },
};

/**
 * Add a pin under the given id. If an entity with that id already exists,
 * Cesium throws — callers should remove() first if they intend to replace one.
 */
export function addPin(viewer: Cesium.Viewer, id: string, look: PinLook, place: PinPlace): void {
  const { color: css, size, outline } = LOOKS[look];
  const color = Cesium.Color.fromCssColorString(css);

  if ('west' in place) {
    viewer.entities.add({
      id,
      rectangle: {
        coordinates: Cesium.Rectangle.fromDegrees(place.west, place.south, place.east, place.north),
        material: color.withAlpha(0.25),
        outline: true,
        outlineColor: color,
      },
    });
    return;
  }

  viewer.entities.add({
    id,
    position: Cesium.Cartesian3.fromDegrees(place.longitude, place.latitude),
    point: {
      pixelSize: size,
      color,
      outlineColor: Cesium.Color.WHITE,
      outlineWidth: outline,
      heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
    },
  });
}

/** Remove the entity with the given id. Returns false (no-op) if no such entity exists. */
export function removeEntity(viewer: Cesium.Viewer, id: string): boolean {
  return viewer.entities.removeById(id);
}
