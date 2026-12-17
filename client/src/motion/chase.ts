// Display smoothing for the chase view: pure TypeScript, no three.js and no DOM.
//
// The motion model's curve is continuous, but its corrections are not smooth enough for a
// camera that sits a kilometre behind the aircraft: a new sample shifts the curve by an error
// offset that decays in about a second, a large error cross-fades, and altitude samples are
// coarse. The chase view therefore draws the aircraft, and puts the camera, at a smoothed pose.
//
// Position and altitude each use a critically damped second-order follower with the target's
// own rate fed forward:  a = ω²(x − y) + 2ω(r − y').  For steady motion (x' = r) it has no lag;
// a correction (a jump in x, or a kink in x') is absorbed smoothly and without overshoot.
import type { MotionConfig } from "./config.ts";
import {
  EARTH_RADIUS_M,
  add,
  dot,
  fromLatLon,
  norm,
  normalize,
  scale,
  sub,
  toLatLon,
  track,
  velocity,
  type Vec3,
} from "./geo.ts";

/** The chase time constants of MotionConfig. */
export type ChaseConfig = Pick<
  MotionConfig,
  "chasePosS" | "chaseAltS" | "chaseHeadingS"
>;

/** Where the motion model draws the chased aircraft. SI units. */
export interface ChaseTarget {
  lat: number;
  lon: number;
  /** Altitude, m. */
  alt: number;
  /** Speed along the drawn curve, m/s. */
  speed: number;
  /** Heading of the drawn curve, degrees clockwise from north. */
  heading: number;
  /** Vertical trend, m/s. */
  vr: number;
  /**
   * True when the data ran out and the model holds the aircraft in place. The smoothed pose
   * then coasts to a stop instead of being pulled back onto the held point.
   */
  stale: boolean;
}

/** The smoothed pose to draw the chased aircraft and place the camera. */
export interface ChasePose {
  lat: number;
  /** Longitude in [-180, 180]. */
  lon: number;
  /** Altitude, m. */
  alt: number;
  /** Heading of the smoothed motion, degrees [0, 360). */
  heading: number;
  /** Speed of the smoothed motion, m/s. */
  speed: number;
  /** Vertical speed of the smoothed altitude, m/s. */
  vr: number;
  /** Heading of the camera behind the aircraft, degrees [0, 360); lags `heading`. */
  cameraHeading: number;
}

/** A step longer than this (a hidden tab, a stalled frame) snaps to the target. */
export const CHASE_MAX_STEP_S = 1;
/** Integration sub-step, as a fraction of the shortest time constant. */
const SUBSTEP = 0.1;
/** Below this speed (m/s) the heading holds. */
const MIN_HEADING_SPEED = 1;

const wrap180 = (deg: number) => ((((deg + 180) % 360) + 360) % 360) - 180;
const wrap360 = (deg: number) => ((deg % 360) + 360) % 360;

/** Smooths the chased aircraft's pose frame by frame. Call reset() for a new aircraft. */
export class ChaseSmoother {
  private cfg: ChaseConfig;
  /** Position on the sphere, m (radius EARTH_RADIUS_M). */
  private p: Vec3 = [EARTH_RADIUS_M, 0, 0];
  /** Velocity tangent to the sphere, m/s. */
  private v: Vec3 = [0, 0, 0];
  private alt = 0;
  private altRate = 0;
  private heading = 0;
  private camHeading = 0;
  private started = false;

  constructor(config: ChaseConfig) {
    this.cfg = { ...config };
  }

  /** Changes the time constants; the current pose stays. */
  configure(config: ChaseConfig): void {
    this.cfg = { ...config };
  }

  /** Forget the pose: the next step starts at its target. */
  reset(): void {
    this.started = false;
  }

  /** Advances the pose by dt seconds towards the target and returns it. */
  step(target: ChaseTarget, dt: number): ChasePose {
    if (!this.started || !(dt >= 0) || dt > CHASE_MAX_STEP_S) this.snap(target);
    else if (dt > 0) {
      const shortest = Math.min(
        this.cfg.chasePosS,
        this.cfg.chaseAltS,
        this.cfg.chaseHeadingS,
      );
      const n = Math.max(1, Math.ceil(dt / (SUBSTEP * shortest)));
      for (let i = 0; i < n; i++) this.integrate(target, dt / n);
    }
    return this.pose();
  }

  private snap(t: ChaseTarget): void {
    const u = fromLatLon(t.lat, t.lon);
    this.p = scale(u, EARTH_RADIUS_M);
    this.v = velocity(u, t.speed, t.heading);
    this.alt = t.alt;
    this.altRate = t.vr;
    this.heading = this.camHeading = wrap360(t.heading);
    this.started = true;
  }

  private integrate(t: ChaseTarget, h: number): void {
    const c = this.cfg;
    const u = normalize(this.p);
    if (t.stale) {
      // Coast to a stop: no pull towards the held point, so no backwards motion.
      this.v = scale(this.v, Math.exp(-h / c.chasePosS));
      this.altRate *= Math.exp(-h / c.chaseAltS);
    } else {
      const xu = fromLatLon(t.lat, t.lon);
      const w = 1 / c.chasePosS;
      // The target velocity, moved to the tangent plane at the smoothed point.
      const r0 = velocity(xu, t.speed, t.heading);
      const r = sub(r0, scale(u, dot(r0, u)));
      const e = sub(scale(xu, EARTH_RADIUS_M), this.p);
      const a = add(scale(e, w * w), scale(sub(r, this.v), 2 * w));
      this.v = add(this.v, scale(a, h));
      const wa = 1 / c.chaseAltS;
      this.altRate +=
        (wa * wa * (t.alt - this.alt) + 2 * wa * (t.vr - this.altRate)) * h;
    }
    // Semi-implicit Euler, then back onto the sphere and its tangent plane.
    const p = add(this.p, scale(this.v, h));
    const pu = normalize(p);
    this.p = scale(pu, EARTH_RADIUS_M);
    this.v = sub(this.v, scale(pu, dot(this.v, pu)));
    this.alt += this.altRate * h;
    if (norm(this.v) > MIN_HEADING_SPEED) this.heading = track(pu, this.v);
    const k = 1 - Math.exp(-h / c.chaseHeadingS);
    this.camHeading = wrap360(
      this.camHeading + wrap180(this.heading - this.camHeading) * k,
    );
  }

  private pose(): ChasePose {
    const [lat, lon] = toLatLon(this.p);
    return {
      lat,
      lon,
      alt: this.alt,
      heading: this.heading,
      speed: norm(this.v),
      vr: this.altRate,
      cameraHeading: this.camHeading,
    };
  }
}
