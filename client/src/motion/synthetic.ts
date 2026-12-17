// Synthetic flights with exact ground truth, for the motion tests and the smoothing lab.
// The app does not import this file.
import {
  add,
  cross,
  fromLatLon,
  greatCircle,
  norm,
  normalize,
  scale,
  toLatLon,
  track,
  velocity,
  type Vec3,
} from "./geo.ts";
import type { MotionSample } from "./model.ts";

export interface Leg {
  /** Duration in seconds. */
  s: number;
  /** Turn rate in degrees per second; positive turns right (clockwise). */
  turn?: number;
  /** Vertical speed in m/s. */
  vs?: number;
  /** Ground acceleration in m/s². */
  accel?: number;
}

export interface SyntheticFlightSpec {
  lat: number;
  lon: number;
  /** Initial track in degrees. */
  heading: number;
  /** Initial ground speed in m/s. */
  speed: number;
  /** Initial altitude in metres. Default 10,000. */
  alt?: number;
  legs: Leg[];
  /** After the legs, the flight goes straight and level for this many seconds. Default 1,800. */
  tailS?: number;
  /** Integration step in seconds. Default 0.25. */
  step?: number;
}

export interface TruthState {
  pos: Vec3;
  latLon: [number, number];
  alt: number;
  gs: number;
  trk: number;
  vr: number;
}

export interface SyntheticFlight {
  /** Seconds of simulated flight from t = 0. */
  duration: number;
  /** Highest ground speed in m/s. */
  maxSpeed: number;
  /** The true state at t; before 0 the flight extends straight back, after `duration` it holds. */
  at(t: number): TruthState;
  /** A motion sample at t. */
  sample(t: number): MotionSample;
}

const D2R = Math.PI / 180;

export function syntheticFlight(spec: SyntheticFlightSpec): SyntheticFlight {
  const step = spec.step ?? 0.25;
  const legsS = spec.legs.reduce((s, l) => s + l.s, 0);
  const duration = legsS + (spec.tailS ?? 1800);
  const n = Math.ceil(duration / step) + 1;
  const ps: Vec3[] = [];
  const vs: Vec3[] = [];
  const alts: number[] = [];
  const vrs: number[] = [];
  let p = fromLatLon(spec.lat, spec.lon);
  let v = velocity(p, spec.speed, spec.heading);
  let alt = spec.alt ?? 10_000;
  let maxSpeed = spec.speed;
  let legIndex = 0;
  let legEnd = spec.legs[0]?.s ?? Infinity;
  for (let i = 0; i < n; i++) {
    const t = i * step;
    while (t >= legEnd && legIndex < spec.legs.length) {
      legIndex++;
      legEnd += spec.legs[legIndex]?.s ?? Infinity;
    }
    const leg: Leg = spec.legs[legIndex] ?? { s: Infinity };
    ps.push(p);
    vs.push(v);
    alts.push(alt);
    vrs.push(leg.vs ?? 0);
    maxSpeed = Math.max(maxSpeed, norm(v));
    // Turn: rotate v about the local vertical; a negative angle about p turns clockwise.
    const th = -(leg.turn ?? 0) * D2R * step;
    v = add(scale(v, Math.cos(th)), scale(cross(p, v), Math.sin(th)));
    if (leg.accel)
      v = scale(
        v,
        Math.max(0, norm(v) + leg.accel * step) / Math.max(norm(v), 1e-9),
      );
    const g = greatCircle(p, v, step);
    p = g.pos;
    v = g.vel;
    alt += (leg.vs ?? 0) * step;
  }

  const at = (t: number): TruthState => {
    if (t < 0) {
      const g = greatCircle(ps[0], vs[0], t);
      return state(g.pos, g.vel, alts[0], vrs[0]);
    }
    const x = Math.min(t, duration) / step;
    const i = Math.min(Math.floor(x), n - 2);
    const f = x - i;
    const lerp = (a: number, b: number) => a + f * (b - a);
    const pos = normalize(add(scale(ps[i], 1 - f), scale(ps[i + 1], f)));
    const vel = add(scale(vs[i], 1 - f), scale(vs[i + 1], f));
    return state(
      pos,
      vel,
      lerp(alts[i], alts[i + 1]),
      f < 1 ? vrs[i] : vrs[i + 1],
    );
  };

  return {
    duration,
    maxSpeed,
    at,
    sample(t) {
      const s = at(t);
      return {
        t,
        lat: s.latLon[0],
        lon: s.latLon[1],
        alt: s.alt,
        gs: s.gs,
        trk: s.trk,
        vr: s.vr,
      };
    },
  };
}

function state(pos: Vec3, vel: Vec3, alt: number, vr: number): TruthState {
  return {
    pos,
    latLon: toLatLon(pos),
    alt,
    gs: norm(vel),
    trk: track(pos, vel),
    vr,
  };
}
