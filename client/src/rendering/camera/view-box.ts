// The geographic box that the camera shows, for the live feed's `bbox`.
// Pure, so it is unit-tested.
import type { BBox } from "../../domain/source.ts";

/** Above this half-width in degrees, the view counts as the whole world. */
export const MAX_BOX_HALF_DEG = 25;
/** Half-width in degrees of the box around a chased aircraft; see `chaseBox`. */
export const CHASE_BOX_HALF_DEG = 1.5;

/**
 * Half the angle at the Earth's centre, in radians, of the ground that a
 * camera `range` Earth radii above the surface sees with a half field of view
 * `halfFov` (radians), looking straight down. Wider views stop at the horizon.
 */
export function visibleHalfAngle(range: number, halfFov: number): number {
  const d = 1 + range;
  const s = d * Math.sin(halfFov);
  if (s >= 1) return Math.acos(1 / d);
  return Math.asin(s) - halfFov;
}

/**
 * A box of half-width halfDeg around a point, or null for the whole world:
 * when the box is too large, or when it crosses the antimeridian (not
 * supported by contract v1).
 */
export function boxAround(
  lon: number,
  lat: number,
  halfDeg: number,
): BBox | null {
  if (!(halfDeg > 0) || halfDeg > MAX_BOX_HALF_DEG) return null;
  const lon0 = ((((lon + 180) % 360) + 360) % 360) - 180;
  const s = Math.max(-90, lat - halfDeg);
  const n = Math.min(90, lat + halfDeg);
  const poleward = Math.max(Math.abs(s), Math.abs(n));
  const dLon =
    poleward >= 89 ? 180 : halfDeg / Math.cos((poleward * Math.PI) / 180);
  if (dLon >= 180) return [-180, s, 180, n];
  const w = lon0 - dLon;
  const e = lon0 + dLon;
  if (w < -180 || e > 180) return null;
  return [w, s, e, n];
}

/** The box to ask for while an aircraft at `p` is chased. */
export const chaseBox = (p: { lon: number; lat: number }): BBox | null =>
  boxAround(p.lon, p.lat, CHASE_BOX_HALF_DEG);
