// The MapLibre camera of the chase view. Pure: no MapLibre import, no DOM.
import type { Point } from "../../domain/flight.ts";

/** The vertical field of view of both cameras, degrees. */
export const CHASE_FOV_DEG = 42;

/** The three.js chase camera, for the basemap to match. */
export interface ChaseView {
  /** The aircraft: the point both cameras look at. */
  center: Point;
  /** The aircraft's altitude, metres above mean sea level. */
  elevation: number;
  /** From the camera to the aircraft, in globe radii. */
  distance: number;
  pitch: number;
  bearing: number;
  offsetX: number;
  offsetY: number;
}

/** The part of a MapLibre map the cameras below use. */
export interface CameraMap {
  getCenterClampedToGround(): boolean;
  setCenterClampedToGround(clamped: boolean): void;
}

/**
 * The `jumpTo` options that match the three.js chase camera: its distance
 * (as a zoom) and its off-center projection (as padding).
 */
export function chaseCamera(view: ChaseView, viewportHeight: number) {
  const focal =
    viewportHeight / (2 * Math.tan((CHASE_FOV_DEG * Math.PI) / 360));
  const latitude = (view.center[1] * Math.PI) / 180;
  return {
    center: view.center,
    elevation: view.elevation,
    pitch: view.pitch,
    bearing: view.bearing,
    zoom: Math.log2(
      (2 * Math.PI * Math.cos(latitude) * focal) / (512 * view.distance),
    ),
    padding: {
      left: Math.max(0, -2 * view.offsetX),
      right: Math.max(0, 2 * view.offsetX),
      top: Math.max(0, -2 * view.offsetY),
      bottom: Math.max(0, 2 * view.offsetY),
    },
  };
}

/**
 * Point the map at the chased aircraft; returns the `jumpTo` options. The
 * center is the aircraft, in the air: MapLibre must not clamp it to the
 * ground, or it draws the ground (without terrain: sea level) at the
 * aircraft's own height, whatever `elevation` says.
 */
export function aimChase(
  map: CameraMap,
  view: ChaseView,
  viewportHeight: number,
) {
  if (map.getCenterClampedToGround()) map.setCenterClampedToGround(false);
  return chaseCamera(view, viewportHeight);
}

/** After a chase: the local (close-up) map looks at a point on the ground again. */
export function aimLocal(map: CameraMap) {
  if (!map.getCenterClampedToGround()) map.setCenterClampedToGround(true);
}
