import { drawDelayS, motionConfig, type MotionConfig } from "./config.ts";
import {
  EARTH_RADIUS_M,
  add,
  greatCircle,
  norm,
  normalize,
  scale,
  sub,
  toLatLon,
  track,
  type Vec3,
} from "./geo.ts";
import { interpolate, secant, toKnot, type Knot } from "./curve.ts";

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
    tr.knots.push(toKnot(sample, last?.alt ?? 0));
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
      // At least D back: a sample as new as the server's poll is about D ahead of tau.
      if (back > Math.max(c.backExtrapolateMaxS, this.delayS)) return null;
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
    return {
      ...interpolate(ks[i], ks[i + 1], tau, c),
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
