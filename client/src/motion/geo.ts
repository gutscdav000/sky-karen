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
/**
 * Length of (x, y, z). Not Math.hypot: V8's hypot allocates on every call,
 * and these vectors are far from overflow.
 */
export const length3 = (x: number, y: number, z: number) =>
  Math.sqrt(x * x + y * y + z * z);
export const norm = (a: Vec3) => length3(a[0], a[1], a[2]);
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
  return Math.atan2(
    length3(
      a[1] * b[2] - a[2] * b[1],
      a[2] * b[0] - a[0] * b[2],
      a[0] * b[1] - a[1] * b[0],
    ),
    dot(a, b),
  );
}

/** A writable 3-vector: the output of the allocation-free variants below. */
export type Vec3Out = [number, number, number];

/** A new zero vector to write into. */
export const vec3 = (): Vec3Out => [0, 0, 0];

/**
 * Writes the local east and north unit vectors at p into e and n. At a pole,
 * east falls back to the +y axis. e and n must not alias p.
 */
export function eastNorthTo(p: Vec3, e: Vec3Out, n: Vec3Out): void {
  // e = cross([0, 0, 1], p), normalized.
  let x = -p[1],
    y = p[0],
    z = 0;
  if (length3(x, y, z) < 1e-12) {
    x = 0;
    y = 1;
    z = 0;
  }
  const len = length3(x, y, z);
  if (len > 0) {
    const k = 1 / len;
    x *= k;
    y *= k;
    z *= k;
  }
  e[0] = x;
  e[1] = y;
  e[2] = z;
  // n = cross(p, e)
  n[0] = p[1] * z - p[2] * y;
  n[1] = p[2] * x - p[0] * z;
  n[2] = p[0] * y - p[1] * x;
}

/** 3D velocity in m/s for a ground speed and a true track (degrees clockwise from north). */
export function velocity(p: Vec3, gs: number, trackDeg: number): Vec3 {
  const e = vec3(),
    n = vec3();
  eastNorthTo(p, e, n);
  const t = trackDeg * D2R;
  return add(scale(e, gs * Math.sin(t)), scale(n, gs * Math.cos(t)));
}

const east = vec3(),
  north = vec3();

/** Track in degrees [0, 360) of a velocity at p. Allocates nothing. */
export function track(p: Vec3, v: Vec3): number {
  eastNorthTo(p, east, north);
  const deg = Math.atan2(dot(v, east), dot(v, north)) / D2R;
  return (deg + 360) % 360;
}

/**
 * Moves along the great circle from p in the direction of velocity v (m/s)
 * for dt seconds (negative dt goes backwards), and writes the position and
 * the velocity there into pos and vel. The outputs may alias the inputs.
 */
export function greatCircleTo(
  p: Vec3,
  v: Vec3,
  dt: number,
  pos: Vec3Out,
  vel: Vec3Out,
): void {
  const p0 = p[0],
    p1 = p[1],
    p2 = p[2];
  const along = dot(v, p);
  const t0 = v[0] - p0 * along,
    t1 = v[1] - p1 * along,
    t2 = v[2] - p2 * along;
  const speed = length3(t0, t1, t2);
  if (speed === 0) {
    pos[0] = p0;
    pos[1] = p1;
    pos[2] = p2;
    vel[0] = vel[1] = vel[2] = 0;
    return;
  }
  const k = 1 / speed;
  const d0 = t0 * k,
    d1 = t1 * k,
    d2 = t2 * k;
  const a = (speed * dt) / EARTH_RADIUS_M;
  const cos = Math.cos(a),
    sin = Math.sin(a);
  pos[0] = p0 * cos + d0 * sin;
  pos[1] = p1 * cos + d1 * sin;
  pos[2] = p2 * cos + d2 * sin;
  normalizeInPlace(pos);
  vel[0] = (p0 * -sin + d0 * cos) * speed;
  vel[1] = (p1 * -sin + d1 * cos) * speed;
  vel[2] = (p2 * -sin + d2 * cos) * speed;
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
  const pos = vec3(),
    vel = vec3();
  greatCircleTo(p, v, dt, pos, vel);
  return { pos, vel };
}

/**
 * Scales v to unit length in place; a zero vector stays zero. Takes no
 * numbers: where V8 does not inline a call, each number argument costs an
 * allocation.
 */
export function normalizeInPlace(v: Vec3Out): void {
  const n = length3(v[0], v[1], v[2]);
  if (n > 0) {
    const k = 1 / n;
    v[0] *= k;
    v[1] *= k;
    v[2] *= k;
  }
}

/**
 * An azimuthal equidistant plane centred on c: points map to metres east and north of c.
 * Distances from c are exact, which keeps short Hermite segments undistorted.
 * Reusable: `set` moves it, and every method can write into a given output.
 */
export class TangentPlane {
  readonly c = vec3();
  readonly e = vec3();
  readonly n = vec3();
  constructor(c?: Vec3) {
    if (c) this.set(c);
  }

  /** Centres the plane on the unit vector c. */
  set(c: Vec3): this {
    this.c[0] = c[0];
    this.c[1] = c[1];
    this.c[2] = c[2];
    eastNorthTo(this.c, this.e, this.n);
    return this;
  }

  toPlane(p: Vec3, out: [number, number] = [0, 0]): [number, number] {
    const c = this.c;
    const along = dot(p, c);
    const s0 = p[0] - c[0] * along,
      s1 = p[1] - c[1] * along,
      s2 = p[2] - c[2] * along;
    const s = length3(s0, s1, s2);
    if (s === 0) {
      out[0] = out[1] = 0;
      return out;
    }
    const r = Math.atan2(s, along) * EARTH_RADIUS_M;
    const e = this.e,
      n = this.n;
    out[0] = ((s0 * e[0] + s1 * e[1] + s2 * e[2]) / s) * r;
    out[1] = ((s0 * n[0] + s1 * n[1] + s2 * n[2]) / s) * r;
    return out;
  }

  fromPlane(x: number, y: number, out: Vec3Out = vec3()): Vec3Out {
    const c = this.c;
    const r = Math.sqrt(x * x + y * y);
    if (r === 0) {
      out[0] = c[0];
      out[1] = c[1];
      out[2] = c[2];
      return out;
    }
    const a = r / EARTH_RADIUS_M;
    const e = this.e,
      n = this.n;
    const kx = x / r,
      ky = y / r;
    const cos = Math.cos(a),
      sin = Math.sin(a);
    out[0] = c[0] * cos + (e[0] * kx + n[0] * ky) * sin;
    out[1] = c[1] * cos + (e[1] * kx + n[1] * ky) * sin;
    out[2] = c[2] * cos + (e[2] * kx + n[2] * ky) * sin;
    normalizeInPlace(out);
    return out;
  }

  /** East and north components of a 3D vector. */
  project(v: Vec3, out: [number, number] = [0, 0]): [number, number] {
    out[0] = dot(v, this.e);
    out[1] = dot(v, this.n);
    return out;
  }

  /** 3D vector of east and north components. */
  lift(x: number, y: number, out: Vec3Out = vec3()): Vec3Out {
    const e = this.e,
      n = this.n;
    out[0] = e[0] * x + n[0] * y;
    out[1] = e[1] * x + n[1] * y;
    out[2] = e[2] * x + n[2] * y;
    return out;
  }
}
