// The curve between two position reports, shared by the live motion model and
// the trace scrubber (flight mode). Pure: no state, no rendering, no DOM.
import type { MotionConfig } from "./config.ts";
import {
  EARTH_RADIUS_M,
  TangentPlane,
  angularDistance,
  dot,
  fromLatLon,
  greatCircleTo,
  length3,
  normalizeInPlace,
  vec3,
  velocity,
  type Vec3,
  type Vec3Out,
} from "./geo.ts";

/** One position report as a curve knot. */
export interface Knot {
  /** Unix seconds. */
  t: number;
  /** Unit vector of the position. */
  p: Vec3;
  /** 3D velocity in m/s, or null when the report had none. */
  v: Vec3 | null;
  /** Altitude, m. */
  alt: number;
  /** Vertical rate, m/s. */
  vr: number;
}

/** The fields of a report that make a knot; null means unknown. */
export interface KnotInput {
  t: number;
  lat: number;
  lon: number;
  alt: number | null;
  gs: number | null;
  trk: number | null;
  vr: number | null;
}

/** The config fields that shape the curve. */
export type CurveConfig = Pick<
  MotionConfig,
  "maxHermiteGapS" | "altRateWeight"
>;

const ok = (x: number | null): x is number => x !== null && Number.isFinite(x);

/** A knot for a report. An unknown altitude keeps `prevAlt`; an unknown rate is 0. */
export function toKnot(r: KnotInput, prevAlt: number): Knot {
  const p = fromLatLon(r.lat, r.lon);
  return {
    t: r.t,
    p,
    v: ok(r.gs) && ok(r.trk) ? velocity(p, r.gs, r.trk) : null,
    alt: ok(r.alt) ? r.alt : prevAlt,
    vr: ok(r.vr) ? r.vr : 0,
  };
}

/** Writes the mean great-circle velocity from knot a to knot b (a.t < b.t) into out. */
export function secantTo(a: Knot, b: Knot, out: Vec3Out): Vec3Out {
  const angle = angularDistance(a.p, b.p);
  const along = dot(a.p, b.p);
  const d0 = b.p[0] - a.p[0] * along,
    d1 = b.p[1] - a.p[1] * along,
    d2 = b.p[2] - a.p[2] * along;
  const n = length3(d0, d1, d2);
  if (n === 0) {
    out[0] = out[1] = out[2] = 0;
    return out;
  }
  const k = (angle * EARTH_RADIUS_M) / (b.t - a.t) / n;
  out[0] = d0 * k;
  out[1] = d1 * k;
  out[2] = d2 * k;
  return out;
}

/** A point on the curve: the output of `interpolateTo`, reusable. */
export interface CurvePoint {
  /** Unit vector of the position. */
  pos: Vec3Out;
  /** 3D velocity in m/s. */
  vel: Vec3Out;
  /** Altitude, m. */
  alt: number;
  /** Vertical trend, m/s. */
  vr: number;
}

/**
 * Writes the position, velocity, altitude and vertical trend at tau, between
 * knots a and b (a.t <= tau <= b.t, a.t < b.t), into out. Allocates nothing.
 */
export function interpolateTo(
  a: Knot,
  b: Knot,
  tau: number,
  c: CurveConfig,
  out: CurvePoint,
): CurvePoint {
  segment(a, b, tau, c, out.pos, out.vel);
  out.alt = altitude(a, b, tau, c.altRateWeight);
  out.vr = a.vr + ((b.vr - a.vr) * (tau - a.t)) / (b.t - a.t);
  return out;
}

/**
 * Position, velocity, altitude and vertical trend at tau, between knots a and
 * b (a.t <= tau <= b.t, a.t < b.t).
 */
export function interpolate(
  a: Knot,
  b: Knot,
  tau: number,
  c: CurveConfig,
): { pos: Vec3; vel: Vec3; alt: number; vr: number } {
  return interpolateTo(a, b, tau, c, {
    pos: vec3(),
    vel: vec3(),
    alt: 0,
    vr: 0,
  });
}

// Scratch for `segment`. Rebuilt for every call; P-2.3 caches it per segment.
const plane = new TangentPlane();
const chord = vec3();
const xy: [number, number] = [0, 0];

/**
 * Writes the position and velocity between two samples into pos and vel:
 * cubic Hermite in a tangent plane at the midpoint.
 */
function segment(
  a: Knot,
  b: Knot,
  tau: number,
  c: CurveConfig,
  pos: Vec3Out,
  vel: Vec3Out,
): void {
  const h = b.t - a.t;
  const m0 = a.p[0] + b.p[0],
    m1 = a.p[1] + b.p[1],
    m2 = a.p[2] + b.p[2];
  if (h > c.maxHermiteGapS || length3(m0, m1, m2) < 1e-9) {
    // Long gap: constant-speed great circle. Hermite tangents scaled by a long h would loop.
    greatCircleTo(a.p, secantTo(a, b, chord), tau - a.t, pos, vel);
    return;
  }
  chord[0] = m0;
  chord[1] = m1;
  chord[2] = m2;
  normalizeInPlace(chord);
  plane.set(chord);
  plane.toPlane(a.p, xy);
  const x0 = xy[0],
    y0 = xy[1];
  plane.toPlane(b.p, xy);
  const x1 = xy[0],
    y1 = xy[1];
  const sx = (x1 - x0) / h;
  const sy = (y1 - y0) / h;
  let ax = sx,
    ay = sy,
    bx = sx,
    by = sy;
  if (a.v) {
    plane.project(a.v, xy);
    ax = xy[0];
    ay = xy[1];
  }
  if (b.v) {
    plane.project(b.v, xy);
    bx = xy[0];
    by = xy[1];
  }
  const u = (tau - a.t) / h;
  const u2 = u * u;
  const u3 = u2 * u;
  const h00 = 2 * u3 - 3 * u2 + 1;
  const h10 = u3 - 2 * u2 + u;
  const h01 = -2 * u3 + 3 * u2;
  const h11 = u3 - u2;
  const d00 = 6 * u2 - 6 * u;
  const d10 = 3 * u2 - 4 * u + 1;
  const d01 = -6 * u2 + 6 * u;
  const d11 = 3 * u2 - 2 * u;
  const x = h00 * x0 + h10 * h * ax + h01 * x1 + h11 * h * bx;
  const y = h00 * y0 + h10 * h * ay + h01 * y1 + h11 * h * by;
  const dx = (d00 * x0 + d01 * x1) / h + d10 * ax + d11 * bx;
  const dy = (d00 * y0 + d01 * y1) / h + d10 * ay + d11 * by;
  plane.fromPlane(x, y, pos);
  plane.lift(dx, dy, vel);
}

/**
 * Altitude between two samples: cubic Hermite whose end tangents blend the vertical rate with
 * the mean climb rate and are limited (Fritsch–Carlson) so the curve never overshoots either
 * sample. Exaggerated 60× on the globe, an overshoot would show as a bounce. With weight 0
 * the curve is linear.
 */
function altitude(a: Knot, b: Knot, tau: number, w: number): number {
  const h = b.t - a.t;
  const s = (b.alt - a.alt) / h;
  const ma = limitedSlope(a.vr, s, w);
  const mb = limitedSlope(b.vr, s, w);
  const u = (tau - a.t) / h;
  const u2 = u * u;
  const u3 = u2 * u;
  return (
    (2 * u3 - 3 * u2 + 1) * a.alt +
    (u3 - 2 * u2 + u) * h * ma +
    (-2 * u3 + 3 * u2) * b.alt +
    (u3 - u2) * h * mb
  );
}

/** An end tangent of `altitude`: vr blended with the mean slope s, then limited. */
function limitedSlope(vr: number, s: number, w: number): number {
  const m = w * vr + (1 - w) * s;
  if (s === 0 || Math.sign(m) !== Math.sign(s)) return 0;
  return Math.sign(s) * Math.min(Math.abs(m), 3 * Math.abs(s));
}
