// Unit-vector geometry on a spherical Earth. Working in 3D unit vectors avoids
// special cases at the ±180° longitude line; the poles need only a fallback east axis.

import { EARTH_RADIUS_M } from "../domain/earth.ts";

export { EARTH_RADIUS_M };
const D2R = Math.PI / 180;

export type Vec3 = readonly [number, number, number];

export const add = (a: Vec3, b: Vec3): Vec3 => [
  a[0] + b[0],
  a[1] + b[1],
  a[2] + b[2],
];
export const sub = (a: Vec3, b: Vec3): Vec3 => [
  a[0] - b[0],
  a[1] - b[1],
  a[2] - b[2],
];
export const scale = (a: Vec3, k: number): Vec3 => [
  a[0] * k,
  a[1] * k,
  a[2] * k,
];
export const dot = (a: Vec3, b: Vec3) =>
  a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const norm = (a: Vec3) => Math.hypot(a[0], a[1], a[2]);
export function normalize(a: Vec3): Vec3 {
  const n = norm(a);
  return n > 0 ? scale(a, 1 / n) : a;
}

/** Unit vector for a latitude and longitude in degrees. */
export function fromLatLon(lat: number, lon: number): Vec3 {
  const p = lat * D2R;
  const l = lon * D2R;
  return [Math.cos(p) * Math.cos(l), Math.cos(p) * Math.sin(l), Math.sin(p)];
}

/** Latitude and longitude in degrees; longitude in [-180, 180]. */
export function toLatLon(v: Vec3): [number, number] {
  const n = normalize(v);
  return [
    Math.asin(Math.max(-1, Math.min(1, n[2]))) / D2R,
    Math.atan2(n[1], n[0]) / D2R,
  ];
}

/** Angle between two unit vectors in radians (stable for small angles). */
export function angularDistance(a: Vec3, b: Vec3): number {
  return Math.atan2(norm(cross(a, b)), dot(a, b));
}

/** Local east and north unit vectors at p. At a pole, east falls back to the +y axis. */
export function eastNorth(p: Vec3): [Vec3, Vec3] {
  const z: Vec3 = [0, 0, 1];
  let e = cross(z, p);
  if (norm(e) < 1e-12) e = [0, 1, 0];
  e = normalize(e);
  return [e, cross(p, e)];
}

/** 3D velocity in m/s for a ground speed and a true track (degrees clockwise from north). */
export function velocity(p: Vec3, gs: number, trackDeg: number): Vec3 {
  const [e, n] = eastNorth(p);
  const t = trackDeg * D2R;
  return add(scale(e, gs * Math.sin(t)), scale(n, gs * Math.cos(t)));
}

/** Track in degrees [0, 360) of a velocity at p. */
export function track(p: Vec3, v: Vec3): number {
  const [e, n] = eastNorth(p);
  const deg = Math.atan2(dot(v, e), dot(v, n)) / D2R;
  return (deg + 360) % 360;
}

/**
 * Moves along the great circle from p in the direction of velocity v (m/s) for dt seconds
 * (negative dt goes backwards). Returns the position and the velocity there.
 */
export function greatCircle(
  p: Vec3,
  v: Vec3,
  dt: number,
): { pos: Vec3; vel: Vec3 } {
  const tangent = sub(v, scale(p, dot(v, p)));
  const speed = norm(tangent);
  if (speed === 0) return { pos: p, vel: [0, 0, 0] };
  const dir = scale(tangent, 1 / speed);
  const a = (speed * dt) / EARTH_RADIUS_M;
  return {
    pos: normalize(add(scale(p, Math.cos(a)), scale(dir, Math.sin(a)))),
    vel: scale(add(scale(p, -Math.sin(a)), scale(dir, Math.cos(a))), speed),
  };
}

/**
 * An azimuthal equidistant plane centred on c: points map to metres east and north of c.
 * Distances from c are exact, which keeps short Hermite segments undistorted.
 */
export class TangentPlane {
  readonly e: Vec3;
  readonly n: Vec3;
  constructor(readonly c: Vec3) {
    [this.e, this.n] = eastNorth(c);
  }

  toPlane(p: Vec3): [number, number] {
    const along = dot(p, this.c);
    const side = sub(p, scale(this.c, along));
    const s = norm(side);
    if (s === 0) return [0, 0];
    const r = Math.atan2(s, along) * EARTH_RADIUS_M;
    return [(dot(side, this.e) / s) * r, (dot(side, this.n) / s) * r];
  }

  fromPlane(x: number, y: number): Vec3 {
    const r = Math.hypot(x, y);
    if (r === 0) return this.c;
    const a = r / EARTH_RADIUS_M;
    const dir = add(scale(this.e, x / r), scale(this.n, y / r));
    return normalize(add(scale(this.c, Math.cos(a)), scale(dir, Math.sin(a))));
  }

  /** East and north components of a 3D vector. */
  project(v: Vec3): [number, number] {
    return [dot(v, this.e), dot(v, this.n)];
  }

  /** 3D vector of east and north components. */
  lift(x: number, y: number): Vec3 {
    return add(scale(this.e, x), scale(this.n, y));
  }
}
