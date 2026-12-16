import * as Cesium from 'cesium';

/**
 * Route preview.
 *
 * Draws a temporary start marker, end marker, and connecting dashed line
 * between two coordinates. Fully independent: owns its own Coordinates
 * shape and its own color palette, imports nothing from any other module
 * in this folder.
 */

/** Plain lat/lon pair, local to route.ts. */
export interface Coordinates {
  longitude: number;
  latitude: number;
}

/** Colors for the route preview's start marker, end marker, and connecting line. */
const ROUTE_COLORS = {
  // The same two colors as the From/To box of the location dialog.
  pickup: Cesium.Color.fromCssColorString('#2ae9c9'),
  dropoff: Cesium.Color.fromCssColorString('#5b7cff'),
  line: Cesium.Color.CYAN
};

export interface RouteOptions {
  /** False: something else already marks the start, only the line and the end are drawn. */
  startPoint?: boolean;
  /** A text under the start point. */
  fromLabel?: string;
  /** A text under the end point. */
  toLabel?: string;
  /** A circle on the ground around a point (the pickup may only move inside it); radius in meters. */
  circle?: { longitude: number; latitude: number; radius: number };
}

/** A text under a point of the route; under, so that whatever stands on the point does not cover it. */
function pointLabel(text: string): Cesium.LabelGraphics.ConstructorOptions {
  return {
    text,
    font: 'bold 13px sans-serif',
    fillColor: Cesium.Color.WHITE,
    outlineColor: Cesium.Color.BLACK,
    outlineWidth: 3,
    style: Cesium.LabelStyle.FILL_AND_OUTLINE,
    verticalOrigin: Cesium.VerticalOrigin.TOP,
    pixelOffset: new Cesium.Cartesian2(0, 8),
    heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
    disableDepthTestDistance: Number.POSITIVE_INFINITY
  };
}

/** The point halfway between two coordinates and the straight-line distance between them in meters. */
export function routeView(from: Coordinates, to: Coordinates): { longitude: number; latitude: number; distance: number } {
  const start = Cesium.Cartesian3.fromDegrees(from.longitude, from.latitude);
  const end = Cesium.Cartesian3.fromDegrees(to.longitude, to.latitude);
  const middle = Cesium.Cartographic.fromCartesian(Cesium.Cartesian3.midpoint(start, end, new Cesium.Cartesian3()));
  return {
    longitude: Cesium.Math.toDegrees(middle.longitude),
    latitude: Cesium.Math.toDegrees(middle.latitude),
    distance: Cesium.Cartesian3.distance(start, end)
  };
}

export interface RouteHandle {
  /** Remove the preview (start marker, end marker, connecting line) from the globe. */
  remove(): void;
}

/** Draw a temporary start marker, end marker, and connecting line between two coordinates (and a circle, if asked). Without an end: the start marker alone. */
export function previewRoute(
  viewer: Cesium.Viewer,
  from: Coordinates,
  to: Coordinates | null,
  { startPoint = true, fromLabel, toLabel, circle }: RouteOptions = {}
): RouteHandle {
  const startPosition = Cesium.Cartesian3.fromDegrees(from.longitude, from.latitude);
  const endPosition = to && Cesium.Cartesian3.fromDegrees(to.longitude, to.latitude);

  const startEntity = startPoint
    ? viewer.entities.add({
        position: startPosition,
        label: fromLabel ? pointLabel(fromLabel) : undefined,
        point: {
          pixelSize: 10,
          color: ROUTE_COLORS.pickup,
          outlineColor: Cesium.Color.BLACK,
          outlineWidth: 1,
          heightReference: Cesium.HeightReference.CLAMP_TO_GROUND
        }
      })
    : null;

  const endEntity = endPosition
    ? viewer.entities.add({
        position: endPosition,
        label: toLabel ? pointLabel(toLabel) : undefined,
        point: {
          pixelSize: 10,
          color: ROUTE_COLORS.dropoff,
          outlineColor: Cesium.Color.BLACK,
          outlineWidth: 1,
          heightReference: Cesium.HeightReference.CLAMP_TO_GROUND
        }
      })
    : null;

  const circleEntity = circle
    ? viewer.entities.add({
        position: Cesium.Cartesian3.fromDegrees(circle.longitude, circle.latitude),
        ellipse: {
          semiMajorAxis: circle.radius,
          semiMinorAxis: circle.radius,
          material: ROUTE_COLORS.line.withAlpha(0.18),
          heightReference: Cesium.HeightReference.CLAMP_TO_GROUND
        }
      })
    : null;

  const lineEntity = endPosition
    ? viewer.entities.add({
        polyline: {
          positions: [startPosition, endPosition],
          width: 3,
          material: new Cesium.PolylineDashMaterialProperty({ color: ROUTE_COLORS.line }),
          clampToGround: true
        }
      })
    : null;

  return {
    remove(): void {
      if (startEntity) viewer.entities.remove(startEntity);
      if (endEntity) viewer.entities.remove(endEntity);
      if (circleEntity) viewer.entities.remove(circleEntity);
      if (lineEntity) viewer.entities.remove(lineEntity);
    }
  };
}