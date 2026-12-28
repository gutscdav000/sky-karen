// The curve between two position reports, shared by the live motion model and
// the trace scrubber (flight mode). No rendering, no DOM; the only state is
// SegmentCache, which the model owns.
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
  /** Vertical rate, m/s; 0 on the ground. */
  vr: number;
  /** 1 on the ground, 0 in the air. */
  ground: number;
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
  /** The aircraft reported that it is on the ground. */
  gnd?: boolean;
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
    // On the ground a vertical rate is noise.
    vr: ok(r.vr) && !r.gnd ? r.vr : 0,
    ground: r.gnd ? 1 : 0,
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
  scratch.build(0, a, b, c);
  return scratch.evaluate(0, tau, out);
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

// Layout of one segment in SegmentCache.seg. MODE_HERMITE: cubic Hermite in a
// tangent plane at the midpoint, as power-form polynomials in u = (tau - t0) / h.
// MODE_ARC: constant-speed great circle from P with velocity V.
const MODE_HERMITE = 0;
const MODE_ARC = 1;
const MODE = 0;
const T0 = 1;
const H = 2;
/** Plane centre, east and north axes (3 each); in MODE_ARC: start point and velocity. */
const C = 3;
const E = 6;
const N = 9;
const P = C;
const V = E;
/** x(u) and y(u) coefficients of u^0..u^3, in metres. */
const X = 12;
const Y = 16;
/** Altitude coefficients of u^0..u^3, in metres. */
const ALT = 20;
/** Vertical rate at t0, and its change per second. */
const VR = 24;
const VR_RATE = 25;
const STRIDE = 26;

/**
 * Per-slot curve constants of the segment being drawn: everything that
 * depends only on the two knots and the config, so a frame only evaluates
 * polynomials and lifts the point back onto the sphere. One slot per
 * aircraft, in typed arrays (struct of arrays), like `MotionFrame`.
 */
export class SegmentCache {
  /** Start and end time of each slot's cached segment; NaN when empty. */
  private t0 = new Float64Array(0);
  private t1 = new Float64Array(0);
  private seg = new Float64Array(0);
  private readonly plane = new TangentPlane();

  constructor(slots = 0) {
    this.reserve(slots);
  }

  /** Makes room for n slots, keeping the contents. */
  reserve(n: number): void {
    const size = this.t0.length;
    if (n <= size) return;
    const next = Math.max(n, size * 2);
    const t0 = new Float64Array(next).fill(NaN);
    const t1 = new Float64Array(next).fill(NaN);
    const seg = new Float64Array(next * STRIDE);
    t0.set(this.t0);
    t1.set(this.t1);
    seg.set(this.seg);
    this.t0 = t0;
    this.t1 = t1;
    this.seg = seg;
  }

  /** Empties one slot: call it when another aircraft or a new track takes it. */
  invalidate(slot: number): void {
    this.t0[slot] = NaN;
    this.t1[slot] = NaN;
  }

  /** Empties every slot: call it when the curve config changes. */
  clear(): void {
    this.t0.fill(NaN);
    this.t1.fill(NaN);
  }

  /**
   * Writes the curve at tau between knots a and b (a.t <= tau <= b.t,
   * a.t < b.t) into out, and builds the slot's segment first unless it holds
   * a..b already. Knots never change, and a track's knot times are unique,
   * so the two times identify the segment within one track.
   */
  interpolateTo(
    slot: number,
    a: Knot,
    b: Knot,
    tau: number,
    c: CurveConfig,
    out: CurvePoint,
  ): CurvePoint {
    if (this.t0[slot] !== a.t || this.t1[slot] !== b.t) {
      this.build(slot, a, b, c);
    }
    return this.evaluate(slot, tau, out);
  }

  /** Computes the constants of the segment a..b into the slot. */
  build(slot: number, a: Knot, b: Knot, c: CurveConfig): void {
    const s = this.seg;
    const o = slot * STRIDE;
    this.t0[slot] = a.t;
    this.t1[slot] = b.t;
    const h = b.t - a.t;
    s[o + T0] = a.t;
    s[o + H] = h;
    altitudeTo(a, b, c.altRateWeight, s, o + ALT);
    s[o + VR] = a.vr;
    s[o + VR_RATE] = (b.vr - a.vr) / h;

    const m0 = a.p[0] + b.p[0],
      m1 = a.p[1] + b.p[1],
      m2 = a.p[2] + b.p[2];
    if (h > c.maxHermiteGapS || length3(m0, m1, m2) < 1e-9) {
      // Long gap: constant-speed great circle. Hermite tangents scaled by a long h would loop.
      s[o + MODE] = MODE_ARC;
      secantTo(a, b, chord);
      for (let k = 0; k < 3; k++) {
        s[o + P + k] = a.p[k];
        s[o + V + k] = chord[k];
      }
      return;
    }
    s[o + MODE] = MODE_HERMITE;
    chord[0] = m0;
    chord[1] = m1;
    chord[2] = m2;
    normalizeInPlace(chord);
    const plane = this.plane.set(chord);
    plane.toPlane(a.p, xy);
    const x0 = xy[0],
      y0 = xy[1];
    plane.toPlane(b.p, xy);
    const x1 = xy[0],
      y1 = xy[1];
    // Without a reported velocity, an end tangent is the mean velocity.
    let ax = (x1 - x0) / h,
      ay = (y1 - y0) / h,
      bx = ax,
      by = ay;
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
    hermiteTo(x0, h * ax, x1, h * bx, s, o + X);
    hermiteTo(y0, h * ay, y1, h * by, s, o + Y);
    for (let k = 0; k < 3; k++) {
      s[o + C + k] = plane.c[k];
      s[o + E + k] = plane.e[k];
      s[o + N + k] = plane.n[k];
    }
  }

  /** Writes the curve of the slot's segment at tau into out. Allocates nothing. */
  evaluate(slot: number, tau: number, out: CurvePoint): CurvePoint {
    const s = this.seg;
    const o = slot * STRIDE;
    const dt = tau - s[o + T0];
    const h = s[o + H];
    const u = dt / h;
    out.alt = poly(s, o + ALT, u);
    out.vr = s[o + VR] + s[o + VR_RATE] * dt;
    if (s[o + MODE] === MODE_ARC) {
      vec[0] = s[o + V];
      vec[1] = s[o + V + 1];
      vec[2] = s[o + V + 2];
      at[0] = s[o + P];
      at[1] = s[o + P + 1];
      at[2] = s[o + P + 2];
      greatCircleTo(at, vec, dt, out.pos, out.vel);
      return out;
    }
    const plane = this.plane;
    for (let k = 0; k < 3; k++) {
      plane.c[k] = s[o + C + k];
      plane.e[k] = s[o + E + k];
      plane.n[k] = s[o + N + k];
    }
    plane.fromPlane(poly(s, o + X, u), poly(s, o + Y, u), out.pos);
    plane.lift(slope(s, o + X, u) / h, slope(s, o + Y, u) / h, out.vel);
    return out;
  }
}

// Scratch for SegmentCache and the uncached `interpolateTo`.
const chord = vec3();
const vec = vec3();
const at = vec3();
const xy: [number, number] = [0, 0];
const scratch = new SegmentCache(1);

/**
 * Writes the power-form coefficients of the cubic Hermite from p0 to p1, with
 * end tangents m0 and m1 per unit u, into s[o..o+3]:
 * p(u) = p0 + m0 u + (3(p1 - p0) - 2 m0 - m1) u^2 + (2(p0 - p1) + m0 + m1) u^3.
 */
function hermiteTo(
  p0: number,
  m0: number,
  p1: number,
  m1: number,
  s: Float64Array,
  o: number,
): void {
  s[o] = p0;
  s[o + 1] = m0;
  s[o + 2] = 3 * (p1 - p0) - 2 * m0 - m1;
  s[o + 3] = 2 * (p0 - p1) + m0 + m1;
}

/** The cubic with coefficients s[o..o+3] at u. */
const poly = (s: Float64Array, o: number, u: number) =>
  ((s[o + 3] * u + s[o + 2]) * u + s[o + 1]) * u + s[o];

/** The derivative over u of the cubic with coefficients s[o..o+3], at u. */
const slope = (s: Float64Array, o: number, u: number) =>
  (3 * s[o + 3] * u + 2 * s[o + 2]) * u + s[o + 1];

/**
 * Writes the coefficients of the altitude between two samples into s[o..o+3]: cubic Hermite whose end tangents blend the vertical rate with
 * the mean climb rate and are limited (Fritsch–Carlson) so the curve never overshoots either
 * sample. Exaggerated 60× on the globe, an overshoot would show as a bounce. With weight 0
 * the curve is linear.
 */
function altitudeTo(
  a: Knot,
  b: Knot,
  w: number,
  s: Float64Array,
  o: number,
): void {
  const h = b.t - a.t;
  const slope = (b.alt - a.alt) / h;
  const ma = limitedSlope(a.vr, slope, w);
  const mb = limitedSlope(b.vr, slope, w);
  hermiteTo(a.alt, h * ma, b.alt, h * mb, s, o);
}

/** An end tangent of `altitudeTo`: vr blended with the mean slope s, then limited. */
function limitedSlope(vr: number, s: number, w: number): number {
  const m = w * vr + (1 - w) * s;
  if (s === 0 || Math.sign(m) !== Math.sign(s)) return 0;
  return Math.sign(s) * Math.min(Math.abs(m), 3 * Math.abs(s));
}
