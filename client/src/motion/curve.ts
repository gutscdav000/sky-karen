// The curve between two position reports, shared by the live motion model and
// the trace scrubber (flight mode). Pure: no state, no rendering, no DOM.
import type { MotionConfig } from "./config.ts";
import {
  EARTH_RADIUS_M,
  TangentPlane,
  add,
  angularDistance,
  dot,
  fromLatLon,
  greatCircle,
  norm,
  normalize,
  scale,
  sub,
  velocity,
  type Vec3,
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

/** Mean great-circle velocity of segment i → i+1, if it exists. */
export function secant(ks: readonly Knot[], i: number): Vec3 | null {
  const a = ks[i];
  const b = ks[i + 1];
  if (!a || !b) return null;
  const angle = angularDistance(a.p, b.p);
  const dir = sub(b.p, scale(a.p, dot(a.p, b.p)));
  const n = norm(dir);
  if (n === 0) return [0, 0, 0];
  return scale(dir, (angle * EARTH_RADIUS_M) / (b.t - a.t) / n);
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
  return {
    ...segment(a, b, tau, c),
    alt: altitude(a, b, tau, c.altRateWeight),
    vr: a.vr + ((b.vr - a.vr) * (tau - a.t)) / (b.t - a.t),
  };
}

/** Position and velocity between two samples: cubic Hermite in a tangent plane at the midpoint. */
function segment(
  a: Knot,
  b: Knot,
  tau: number,
  c: CurveConfig,
): { pos: Vec3; vel: Vec3 } {
  const h = b.t - a.t;
  const mid = add(a.p, b.p);
  if (h > c.maxHermiteGapS || norm(mid) < 1e-9) {
    // Long gap: constant-speed great circle. Hermite tangents scaled by a long h would loop.
    return greatCircle(a.p, secant([a, b], 0)!, tau - a.t);
  }
  const plane = new TangentPlane(normalize(mid));
  const [x0, y0] = plane.toPlane(a.p);
  const [x1, y1] = plane.toPlane(b.p);
  const sx = (x1 - x0) / h;
  const sy = (y1 - y0) / h;
  const [ax, ay] = a.v ? plane.project(a.v) : [sx, sy];
  const [bx, by] = b.v ? plane.project(b.v) : [sx, sy];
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
  return { pos: plane.fromPlane(x, y), vel: plane.lift(dx, dy) };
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
  const limit = (vr: number) => {
    const m = w * vr + (1 - w) * s;
    if (s === 0 || Math.sign(m) !== Math.sign(s)) return 0;
    return Math.sign(s) * Math.min(Math.abs(m), 3 * Math.abs(s));
  };
  const ma = limit(a.vr);
  const mb = limit(b.vr);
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
