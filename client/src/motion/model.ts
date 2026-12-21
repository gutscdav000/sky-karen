import { drawDelayS, motionConfig, type MotionConfig } from "./config.ts";
import {
  EARTH_RADIUS_M,
  greatCircleTo,
  length3,
  normalizeInPlace,
  toLatLon,
  track,
  vec3,
  type Vec3,
  type Vec3Out,
} from "./geo.ts";
import {
  SegmentCache,
  secantTo,
  toKnot,
  type CurvePoint,
  type Knot,
} from "./curve.ts";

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
  id: string;
  /** Index into the MotionFrame buffers; fixed while the track lives. */
  slot: number;
  knots: Knot[];
  appearTau: number | null;
  heading: number;
  /** Position offset in unit-sphere units, applied at offTau and decaying after. */
  off: Vec3Out;
  offTau: number;
  altOff: number;
  altOffTau: number;
  ghost: { pose: DrawPose; tau: number } | null;
}

/** The curve at a draw time. The model reuses its instances. */
interface Raw extends CurvePoint {
  phase: MotionPhase;
  /** Draw time minus the last sample's time. */
  age: number;
  /** Fade-in and stale opacity; set by `drawn`. */
  opacity: number;
}

const newRaw = (): Raw => ({
  pos: vec3(),
  vel: vec3(),
  alt: 0,
  vr: 0,
  phase: "interpolated",
  age: 0,
  opacity: 0,
});

/** `MotionFrame.phase` codes: the index of each phase in this list. */
export const MOTION_PHASES: readonly MotionPhase[] = [
  "interpolated",
  "predicted",
  "stale",
];
const PHASE_CODE: Record<MotionPhase, number> = {
  interpolated: 0,
  predicted: 1,
  stale: 2,
};

const ZERO: Vec3 = [0, 0, 0];
const MAX_KNOTS_FACTOR = 4;
const INITIAL_SLOTS = 64;

/**
 * The draw state of every aircraft at one draw time, as one array per field
 * (struct of arrays). Each aircraft owns a slot for as long as the model
 * holds it; `indexOf` finds it. The model overwrites the buffers on every
 * `draw` and grows them only when the fleet grows, so read what you need
 * before the next `draw`.
 */
export class MotionFrame {
  /** Slots in use are below this; a freed slot below it has a null id. */
  count = 0;
  /** Aircraft id of each slot, or null for a free slot. */
  ids: (string | null)[] = [];
  /** 1 when the slot's aircraft was drawn in this frame, else 0. */
  drawn = new Uint8Array(INITIAL_SLOTS);
  /** Unit vector of the position (no altitude): x, y, z per slot. */
  pos = new Float64Array(INITIAL_SLOTS * 3);
  /** Velocity along the drawn curve in m/s: x, y, z per slot. */
  vel = new Float64Array(INITIAL_SLOTS * 3);
  /** Altitude in metres. */
  alt = new Float64Array(INITIAL_SLOTS);
  /** Heading in degrees [0, 360), from the drawn curve's direction. */
  heading = new Float64Array(INITIAL_SLOTS);
  /** Speed along the drawn curve in m/s. */
  speed = new Float64Array(INITIAL_SLOTS);
  /** Vertical trend in m/s; see `DrawState.vr`. */
  vr = new Float64Array(INITIAL_SLOTS);
  /** 0..1. */
  opacity = new Float64Array(INITIAL_SLOTS);
  /** During a cross-fade: the old position's opacity, else NaN. */
  ghostOpacity = new Float64Array(INITIAL_SLOTS);
  /** Index into MOTION_PHASES. */
  phase = new Uint8Array(INITIAL_SLOTS);

  constructor(private readonly slots: ReadonlyMap<string, Track>) {}

  /** The slot of aircraft `id` if it was drawn in this frame, else -1. */
  indexOf(id: string): number {
    const slot = this.slots.get(id)?.slot;
    return slot !== undefined && this.drawn[slot] === 1 ? slot : -1;
  }

  /** Makes room for `n` slots, keeping the contents. The model calls it. */
  reserve(n: number): void {
    const size = this.drawn.length;
    if (n <= size) return;
    const next = Math.max(n, size * 2);
    const grow = <A extends Float64Array | Uint8Array>(a: A, k = 1): A => {
      const b = new (a.constructor as new (n: number) => A)(next * k);
      b.set(a);
      return b;
    };
    this.drawn = grow(this.drawn);
    this.pos = grow(this.pos, 3);
    this.vel = grow(this.vel, 3);
    this.alt = grow(this.alt);
    this.heading = grow(this.heading);
    this.speed = grow(this.speed);
    this.vr = grow(this.vr);
    this.opacity = grow(this.opacity);
    this.ghostOpacity = grow(this.ghostOpacity);
    this.phase = grow(this.phase);
  }
}

/**
 * Turns irregular position samples into smooth motion at a draw time `tau = serverNow - D`.
 * Pure: no rendering and no DOM; time comes in as arguments.
 */
export class MotionModel {
  private cfg: MotionConfig;
  /** By id, in the order the aircraft appeared. */
  private readonly tracks = new Map<string, Track>();
  private readonly out = new MotionFrame(this.tracks);
  /** Freed slots, reused before the frame grows. */
  private readonly free: number[] = [];
  /** The constants of each slot's segment being drawn. */
  private readonly segments = new SegmentCache();
  // Scratch for the curve at a draw time; ingest needs two at once.
  private readonly now = newRaw();
  private readonly then = newRaw();
  private readonly chord = vec3();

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
    this.segments.clear();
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
        id,
        slot: this.claimSlot(id),
        knots: [],
        appearTau: null,
        heading: sample.trk ?? 0,
        off: vec3(),
        offTau: tau,
        altOff: 0,
        altOffTau: tau,
        ghost: null,
      };
      this.tracks.set(id, tr);
    }
    const last = tr.knots.at(-1);
    if (last && sample.t <= last.t) return;

    const before =
      tr.appearTau !== null && this.drawn(tr, tau, this.then)
        ? this.then
        : null;
    tr.knots.push(toKnot(sample, last?.alt ?? 0));
    this.trim(tr, tau);

    if (!before) return;
    const after = this.now;
    if (!this.raw(tr, tau, after)) return;
    const e0 = before.pos[0] - after.pos[0],
      e1 = before.pos[1] - after.pos[1],
      e2 = before.pos[2] - after.pos[2];
    if (length3(e0, e1, e2) * EARTH_RADIUS_M > this.config.crossfadeKm * 1000) {
      const pos: Vec3 = [before.pos[0], before.pos[1], before.pos[2]];
      const [lat, lon] = toLatLon(pos);
      tr.ghost = {
        pose: {
          pos,
          lat,
          lon,
          alt: before.alt,
          heading: tr.heading,
          opacity: before.opacity,
        },
        tau,
      };
      tr.off[0] = tr.off[1] = tr.off[2] = 0;
      tr.altOff = 0;
    } else {
      tr.off[0] = e0;
      tr.off[1] = e1;
      tr.off[2] = e2;
      tr.offTau = tau;
      tr.altOff = before.alt - after.alt;
      tr.altOffTau = tau;
    }
  }

  /** Removes an aircraft at once (the server's `rm` list). */
  remove(id: string): void {
    const tr = this.tracks.get(id);
    if (tr) this.drop(tr);
  }

  /**
   * Draws every aircraft at `serverNow - D` into the model's one MotionFrame
   * and returns it: the same object, with the same buffers unless the fleet
   * grew. Drops aircraft whose stale fade has ended. Allocates nothing in
   * steady state.
   */
  draw(serverNow: number): MotionFrame {
    const tau = serverNow - this.delayS;
    const f = this.out;
    const s = this.now;
    for (const tr of this.tracks.values()) {
      const ks = tr.knots;
      const i = tr.slot;
      if (
        ks.length === 0 ||
        tau - ks[ks.length - 1].t >= this.config.staleRemoveS
      ) {
        this.drop(tr);
        continue;
      }
      if (!this.drawn(tr, tau, s)) {
        f.drawn[i] = 0;
        continue;
      }
      if (tr.appearTau === null || tau < tr.appearTau) tr.appearTau = tau;
      this.write(tr, tau, s, i);
    }
    return f;
  }

  /**
   * Draw states at `serverNow - D`, as new objects: a snapshot of `draw` for
   * tests and other callers outside the frame loop. Drops aircraft whose
   * stale fade has ended.
   */
  frame(serverNow: number): DrawState[] {
    const f = this.draw(serverNow);
    const out: DrawState[] = [];
    for (const tr of this.tracks.values()) {
      const i = tr.slot;
      if (!f.drawn[i]) continue;
      const pos: Vec3 = [f.pos[i * 3], f.pos[i * 3 + 1], f.pos[i * 3 + 2]];
      const [lat, lon] = toLatLon(pos);
      const ghost = f.ghostOpacity[i];
      out.push({
        id: tr.id,
        pos,
        lat,
        lon,
        alt: f.alt[i],
        heading: f.heading[i],
        speed: f.speed[i],
        vr: f.vr[i],
        phase: MOTION_PHASES[f.phase[i]],
        opacity: f.opacity[i],
        ghost:
          tr.ghost && !Number.isNaN(ghost)
            ? { ...tr.ghost.pose, opacity: ghost }
            : undefined,
      });
    }
    return out;
  }

  /** Writes the drawn values d into slot i, and keeps the heading and ghost on the track. */
  private write(tr: Track, tau: number, d: Raw, i: number): void {
    const f = this.out;
    const speed = length3(d.vel[0], d.vel[1], d.vel[2]);
    const heading = speed > 1e-3 ? track(d.pos, d.vel) : tr.heading;
    let opacity = d.opacity;
    let ghost = NaN;
    if (tr.ghost) {
      const k = (tau - tr.ghost.tau) / this.config.crossfadeS;
      if (k < 1 && k >= 0) {
        opacity *= k;
        ghost = tr.ghost.pose.opacity * (1 - k);
      } else tr.ghost = null;
    }
    tr.heading = heading;
    f.drawn[i] = 1;
    f.pos[i * 3] = d.pos[0];
    f.pos[i * 3 + 1] = d.pos[1];
    f.pos[i * 3 + 2] = d.pos[2];
    f.vel[i * 3] = d.vel[0];
    f.vel[i * 3 + 1] = d.vel[1];
    f.vel[i * 3 + 2] = d.vel[2];
    f.alt[i] = d.alt;
    f.heading[i] = heading;
    f.speed[i] = speed;
    f.vr[i] = d.vr;
    f.opacity[i] = opacity;
    f.ghostOpacity[i] = ghost;
    f.phase[i] = PHASE_CODE[d.phase];
  }

  /** A slot for a new aircraft: a freed one, else a new one at the end. */
  private claimSlot(id: string): number {
    const f = this.out;
    const slot = this.free.pop() ?? f.count++;
    f.reserve(f.count);
    this.segments.reserve(f.count);
    this.segments.invalidate(slot);
    f.ids[slot] = id;
    f.drawn[slot] = 0;
    return slot;
  }

  private drop(tr: Track): void {
    this.tracks.delete(tr.id);
    this.out.ids[tr.slot] = null;
    this.out.drawn[tr.slot] = 0;
    this.free.push(tr.slot);
  }

  /**
   * Writes the raw curve plus decaying offsets, with the fade-in and stale
   * opacity, into out. False when tau is too far before the first sample.
   */
  private drawn(tr: Track, tau: number, out: Raw): boolean {
    if (!this.raw(tr, tau, out)) return false;
    const c = this.config;
    const k = Math.exp(-Math.max(0, tau - tr.offTau) / c.errorDecayS);
    const ka = Math.exp(-Math.max(0, tau - tr.altOffTau) / c.altErrorDecayS);
    const fadeIn =
      tr.appearTau === null ? 0 : clamp01((tau - tr.appearTau) / c.fadeInS);
    const stale =
      1 -
      clamp01(
        (out.age - c.staleFadeStartS) / (c.staleRemoveS - c.staleFadeStartS),
      );
    const p = out.pos;
    p[0] += tr.off[0] * k;
    p[1] += tr.off[1] * k;
    p[2] += tr.off[2] * k;
    normalizeInPlace(p);
    out.alt += tr.altOff * ka;
    out.opacity = fadeIn * stale;
    return true;
  }

  /**
   * Writes the sample curve at tau, without offsets, into out. False when tau
   * is too far before the first sample.
   */
  private raw(tr: Track, tau: number, out: Raw): boolean {
    const ks = tr.knots;
    const c = this.config;
    const first = ks[0];
    const last = ks[ks.length - 1];
    if (tau < first.t) {
      const back = first.t - tau;
      // At least D back: a sample as new as the server's poll is about D ahead of tau.
      if (back > Math.max(c.backExtrapolateMaxS, this.delayS)) return false;
      greatCircleTo(first.p, this.velocityAt(ks, 0), -back, out.pos, out.vel);
      out.alt = first.alt - first.vr * Math.min(back, c.altDrMaxS);
      out.vr = back <= c.altDrMaxS ? first.vr : 0;
      out.phase = "predicted";
      out.age = tau - last.t;
      return true;
    }
    if (tau >= last.t) {
      const age = tau - last.t;
      const n = ks.length - 1;
      greatCircleTo(
        last.p,
        this.velocityAt(ks, n),
        Math.min(age, c.drMaxS),
        out.pos,
        out.vel,
      );
      const phase: MotionPhase =
        age === 0 ? "interpolated" : age <= c.drMaxS ? "predicted" : "stale";
      if (phase === "stale") out.vel[0] = out.vel[1] = out.vel[2] = 0;
      out.alt = last.alt + last.vr * Math.min(age, c.altDrMaxS);
      out.vr = phase === "stale" || age > c.altDrMaxS ? 0 : last.vr;
      out.phase = phase;
      out.age = age;
      return true;
    }
    let i = ks.length - 2;
    while (ks[i].t > tau) i--;
    this.segments.interpolateTo(tr.slot, ks[i], ks[i + 1], tau, c, out);
    out.phase = "interpolated";
    out.age = tau - last.t;
    return true;
  }

  /**
   * The dead-reckoning velocity of end knot ks[i] (the first or the last):
   * its reported velocity, else the secant of its segment, else zero.
   */
  private velocityAt(ks: readonly Knot[], i: number): Vec3 {
    const k = ks[i];
    if (k.v) return k.v;
    if (ks.length < 2) return ZERO;
    return i === 0
      ? secantTo(ks[0], ks[1], this.chord)
      : secantTo(ks[i - 1], ks[i], this.chord);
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
