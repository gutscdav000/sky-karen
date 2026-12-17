import { drawDelayS, motionConfig, type MotionConfig } from "./config.ts";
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
  toLatLon,
  track,
  velocity,
  type Vec3,
} from "./geo.ts";

/** One position report of one aircraft, provider-neutral. */
export interface MotionSample {
  /** Server time of the position, unix seconds (whole seconds from OpenSky). */
  t: number;
  lat: number;
  lon: number;
  /** Altitude in metres; `null` keeps the previous altitude. */
  alt: number | null;
  /** Ground speed in m/s; `null` uses the mean speed between samples. */
  gs: number | null;
  /** True track in degrees clockwise from north. */
  trk: number | null;
  /** Vertical rate in m/s. */
  vr: number | null;
}

/**
 * `interpolated`: between two samples. `predicted`: dead reckoning past the last sample, or
 * before the first. `stale`: dead reckoning ran out; held in place while it fades out.
 */
export type MotionPhase = "interpolated" | "predicted" | "stale";

export interface DrawPose {
  /** Unit vector of the position (no altitude). */
  pos: Vec3;
  lat: number;
  /** Longitude in [-180, 180]. */
  lon: number;
  /** Altitude in metres. */
  alt: number;
  /** Heading in degrees [0, 360), from the drawn curve's direction. */
  heading: number;
  /** 0..1. */
  opacity: number;
}

export interface DrawState extends DrawPose {
  id: string;
  /** Speed along the drawn curve in m/s. */
  speed: number;
  /**
   * Vertical trend in m/s: the reported vertical rates, interpolated between the two samples
   * around the draw time. It holds the last rate while altitude dead-reckons, then is 0.
   */
  vr: number;
  phase: MotionPhase;
  /** During a cross-fade: the old position, held in place while it fades out. */
  ghost?: DrawPose;
}

interface Knot {
  t: number;
  p: Vec3;
  /** 3D velocity in m/s, or null when the sample had none. */
  v: Vec3 | null;
  alt: number;
  vr: number;
}

interface Track {
  knots: Knot[];
  appearTau: number | null;
  heading: number;
  /** Position offset in unit-sphere units, applied at offTau and decaying after. */
  off: Vec3;
  offTau: number;
  altOff: number;
  altOffTau: number;
  ghost: { pose: DrawPose; tau: number } | null;
}

interface Raw {
  pos: Vec3;
  vel: Vec3;
  alt: number;
  vr: number;
  phase: MotionPhase;
  /** Draw time minus the last sample's time. */
  age: number;
}

const ZERO: Vec3 = [0, 0, 0];
const MAX_KNOTS_FACTOR = 4;

/**
 * Turns irregular position samples into smooth motion at a draw time `tau = serverNow - D`.
 * Pure: no rendering and no DOM; time comes in as arguments.
 */
export class MotionModel {
  private cfg: MotionConfig;
  private readonly tracks = new Map<string, Track>();

  constructor(config: Partial<MotionConfig> = {}) {
    this.cfg = motionConfig(config);
  }

  get config(): Readonly<MotionConfig> {
    return this.cfg;
  }

  /**
   * Sets the expected seconds between snapshots (the server's `next_poll_s`).
   * The draw delay follows it unless `delayS` is set. Throws on an invalid value.
   */
  setNextPollS(seconds: number): void {
    if (seconds === this.cfg.nextPollS) return;
    this.cfg = motionConfig({ ...this.cfg, nextPollS: seconds });
  }

  /** Draw delay D in seconds. */
  get delayS(): number {
    return drawDelayS(this.config);
  }

  /** Number of aircraft held. */
  get size(): number {
    return this.tracks.size;
  }

  has(id: string): boolean {
    return this.tracks.has(id);
  }

  /** Adds a sample. Samples not newer than the last one are ignored. */
  ingest(id: string, sample: MotionSample, serverNow: number): void {
    if (![sample.t, sample.lat, sample.lon].every(Number.isFinite)) return;
    const tau = serverNow - this.delayS;
    let tr = this.tracks.get(id);
    if (!tr) {
      tr = {
        knots: [],
        appearTau: null,
        heading: sample.trk ?? 0,
        off: ZERO,
        offTau: tau,
        altOff: 0,
        altOffTau: tau,
        ghost: null,
      };
      this.tracks.set(id, tr);
    }
    const last = tr.knots.at(-1);
    if (last && sample.t <= last.t) return;

    const before = tr.appearTau === null ? null : this.drawn(tr, tau);
    const p = fromLatLon(sample.lat, sample.lon);
    const hasVel =
      sample.gs !== null &&
      sample.trk !== null &&
      Number.isFinite(sample.gs) &&
      Number.isFinite(sample.trk);
    tr.knots.push({
      t: sample.t,
      p,
      v: hasVel ? velocity(p, sample.gs!, sample.trk!) : null,
      alt:
        sample.alt !== null && Number.isFinite(sample.alt)
          ? sample.alt
          : (last?.alt ?? 0),
      vr: sample.vr !== null && Number.isFinite(sample.vr) ? sample.vr : 0,
    });
    this.trim(tr, tau);

    if (!before) return;
    const after = this.raw(tr, tau);
    if (!after) return;
    const err = sub(before.pos, after.pos);
    if (norm(err) * EARTH_RADIUS_M > this.config.crossfadeKm * 1000) {
      const [lat, lon] = toLatLon(before.pos);
      tr.ghost = {
        pose: {
          pos: before.pos,
          lat,
          lon,
          alt: before.alt,
          heading: tr.heading,
          opacity: before.opacity,
        },
        tau,
      };
      tr.off = ZERO;
      tr.altOff = 0;
    } else {
      tr.off = err;
      tr.offTau = tau;
      tr.altOff = before.alt - after.alt;
      tr.altOffTau = tau;
    }
  }

  /** Removes an aircraft at once (the server's `rm` list). */
  remove(id: string): void {
    this.tracks.delete(id);
  }

  /** Draw states at `serverNow - D`. Drops aircraft whose stale fade has ended. */
  frame(serverNow: number): DrawState[] {
    const tau = serverNow - this.delayS;
    const out: DrawState[] = [];
    for (const [id, tr] of this.tracks) {
      const lastT = tr.knots.at(-1)?.t;
      if (lastT === undefined || tau - lastT >= this.config.staleRemoveS) {
        this.tracks.delete(id);
        continue;
      }
      const d = this.drawn(tr, tau);
      if (!d) continue;
      if (tr.appearTau === null || tau < tr.appearTau) tr.appearTau = tau;
      const state = this.state(id, tr, tau, d);
      tr.heading = state.heading;
      if (tr.ghost && !state.ghost) tr.ghost = null;
      out.push(state);
    }
    return out;
  }

  /**
   * The draw state of one aircraft at `serverNow - D`, without changing the model: frame()
   * alone advances fade-ins, cross-fades and removal. Use it to draw one aircraft at an exact
   * time between frames. Undefined when the aircraft is unknown or not drawable.
   */
  peek(id: string, serverNow: number): DrawState | undefined {
    const tr = this.tracks.get(id);
    if (!tr) return undefined;
    const tau = serverNow - this.delayS;
    const lastT = tr.knots.at(-1)?.t;
    if (lastT === undefined || tau - lastT >= this.config.staleRemoveS)
      return undefined;
    const d = this.drawn(tr, tau);
    return d ? this.state(id, tr, tau, d) : undefined;
  }

  /** The draw state for drawn values d; reads the track but does not change it. */
  private state(
    id: string,
    tr: Track,
    tau: number,
    d: Raw & { opacity: number },
  ): DrawState {
    const speed = norm(d.vel);
    const heading = speed > 1e-3 ? track(d.pos, d.vel) : tr.heading;
    let opacity = d.opacity;
    let ghost: DrawPose | undefined;
    if (tr.ghost) {
      const k = (tau - tr.ghost.tau) / this.config.crossfadeS;
      if (k < 1 && k >= 0) {
        opacity *= k;
        ghost = {
          ...tr.ghost.pose,
          opacity: tr.ghost.pose.opacity * (1 - k),
        };
      }
    }
    const [lat, lon] = toLatLon(d.pos);
    return {
      id,
      pos: d.pos,
      lat,
      lon,
      alt: d.alt,
      heading,
      speed,
      vr: d.vr,
      phase: d.phase,
      opacity,
      ghost,
    };
  }

  /** Raw curve plus decaying offsets, with the fade-in and stale opacity. */
  private drawn(tr: Track, tau: number): (Raw & { opacity: number }) | null {
    const r = this.raw(tr, tau);
    if (!r) return null;
    const c = this.config;
    const k = Math.exp(-Math.max(0, tau - tr.offTau) / c.errorDecayS);
    const ka = Math.exp(-Math.max(0, tau - tr.altOffTau) / c.altErrorDecayS);
    const fadeIn =
      tr.appearTau === null ? 0 : clamp01((tau - tr.appearTau) / c.fadeInS);
    const stale =
      1 -
      clamp01(
        (r.age - c.staleFadeStartS) / (c.staleRemoveS - c.staleFadeStartS),
      );
    return {
      ...r,
      pos: normalize(add(r.pos, scale(tr.off, k))),
      alt: r.alt + tr.altOff * ka,
      opacity: fadeIn * stale,
    };
  }

  /** The sample curve at tau, without offsets. Null when tau is too far before the first sample. */
  private raw(tr: Track, tau: number): Raw | null {
    const ks = tr.knots;
    const c = this.config;
    const first = ks[0];
    const last = ks[ks.length - 1];
    if (tau < first.t) {
      const back = first.t - tau;
      if (back > c.backExtrapolateMaxS) return null;
      const g = greatCircle(first.p, first.v ?? secant(ks, 0) ?? ZERO, -back);
      return {
        pos: g.pos,
        vel: g.vel,
        alt: first.alt - first.vr * Math.min(back, c.altDrMaxS),
        vr: back <= c.altDrMaxS ? first.vr : 0,
        phase: "predicted",
        age: tau - last.t,
      };
    }
    if (tau >= last.t) {
      const age = tau - last.t;
      const g = greatCircle(
        last.p,
        last.v ?? secant(ks, ks.length - 2) ?? ZERO,
        Math.min(age, c.drMaxS),
      );
      const phase: MotionPhase =
        age === 0 ? "interpolated" : age <= c.drMaxS ? "predicted" : "stale";
      return {
        pos: g.pos,
        vel: phase === "stale" ? ZERO : g.vel,
        alt: last.alt + last.vr * Math.min(age, c.altDrMaxS),
        vr: phase === "stale" || age > c.altDrMaxS ? 0 : last.vr,
        phase,
        age,
      };
    }
    let i = ks.length - 2;
    while (ks[i].t > tau) i--;
    const a = ks[i];
    const b = ks[i + 1];
    return {
      ...segment(a, b, tau, c),
      alt: altitude(a, b, tau, c.altRateWeight),
      vr: a.vr + ((b.vr - a.vr) * (tau - a.t)) / (b.t - a.t),
      phase: "interpolated",
      age: tau - last.t,
    };
  }

  /** Keeps at most bufferSize samples, but never drops the segment being drawn. */
  private trim(tr: Track, tau: number): void {
    const ks = tr.knots;
    const n = this.config.bufferSize;
    while (
      ks.length > n &&
      (ks[1].t <= tau || ks.length > n * MAX_KNOTS_FACTOR)
    )
      ks.shift();
  }
}

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

/** Mean great-circle velocity of segment i → i+1, if it exists. */
function secant(ks: Knot[], i: number): Vec3 | null {
  const a = ks[i];
  const b = ks[i + 1];
  if (!a || !b) return null;
  const angle = angularDistance(a.p, b.p);
  const dir = sub(b.p, scale(a.p, dot(a.p, b.p)));
  const n = norm(dir);
  if (n === 0) return ZERO;
  return scale(dir, (angle * EARTH_RADIUS_M) / (b.t - a.t) / n);
}

/** Position and velocity between two samples: cubic Hermite in a tangent plane at the midpoint. */
function segment(
  a: Knot,
  b: Knot,
  tau: number,
  c: MotionConfig,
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
 * sample. Exaggerated 60× on the globe, an overshoot would show as a bounce.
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
