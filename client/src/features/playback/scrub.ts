// Flight mode scrubbing: where the tracked aircraft is at a time along its
// trace, and how the playback bar maps to time. Pure: no DOM, no rendering.
import type { Position } from "../../domain/flight.ts";
import { FEET_PER_METRE } from "../../domain/earth.ts";
import { drawnAltitude } from "../../domain/ground.ts";
import type { Trace, TraceLeg } from "../../domain/trace.ts";
import { DEFAULT_MOTION_CONFIG } from "../../motion/config.ts";
import {
  interpolate,
  toKnot,
  type CurveConfig,
  type Knot,
} from "../../motion/curve.ts";
import { norm, toLatLon, track, type Vec3 } from "../../motion/geo.ts";

const KNOTS_PER_MPS = 3600 / 1852;

/**
 * The trace curve: the motion model's Hermite curve between reports, with a
 * linear altitude (weight 0). The globe draws the path with linear altitude,
 * so the aircraft stays on its line.
 */
const TRACE_CURVE: CurveConfig = {
  maxHermiteGapS: DEFAULT_MOTION_CONFIG.maxHermiteGapS,
  altRateWeight: 0,
};

/**
 * Bar values this share of the span from the right end snap to the live end,
 * so a drag to the end reaches it on any screen.
 */
export const LIVE_SNAP = 0.01;

/** The time span of the playback bar, Unix seconds. */
export interface ScrubRange {
  start: number;
  /** The live end: live time, or the last trace position if the aircraft is not live. */
  end: number;
}

/** Time of the last position of a trace. */
export function lastTraceTime(trace: Trace): number {
  const leg = trace.legs[trace.legs.length - 1];
  return leg.t[leg.t.length - 1];
}

/**
 * From the first position of the trace to the live end: `liveT` if the
 * aircraft is in the live data, else the last trace position. A trace newer
 * than the live draw time ends at its last position.
 */
export function scrubRange(trace: Trace, liveT?: number): ScrubRange {
  const last = lastTraceTime(trace);
  return {
    start: trace.legs[0].t[0],
    end: liveT === undefined ? last : Math.max(last, liveT),
  };
}

const clamp = (x: number, lo: number, hi: number) =>
  Math.min(hi, Math.max(lo, x));

/** Position of time t on the bar, 0 (start) to 1 (live end). */
export function barFraction(t: number, r: ScrubRange): number {
  const span = r.end - r.start;
  return span > 0 ? clamp((t - r.start) / span, 0, 1) : 1;
}

/** The time at a bar fraction (0..1). */
export function timeAtFraction(f: number, r: ScrubRange): number {
  return r.start + clamp(f, 0, 1) * (r.end - r.start);
}

/**
 * The scrub position for a bar value (Unix seconds): null at the live end
 * (within LIVE_SNAP of it), otherwise the value inside the range.
 */
export function scrubAt(
  value: number,
  r: ScrubRange,
  snap = LIVE_SNAP,
): number | null {
  if (value >= r.end - (r.end - r.start) * snap) return null;
  return clamp(value, r.start, r.end);
}

/**
 * One playback step: `elapsed` real seconds (at most 1, like the simulator)
 * at `speed`. Reaching the live end returns null.
 */
export function playScrub(
  at: number,
  elapsed: number,
  speed: number,
  r: ScrubRange,
): number | null {
  const next = Math.max(at, r.start) + Math.min(1, elapsed) * speed;
  return next >= r.end ? null : next;
}

/**
 * Where the scrubbed aircraft is: `leg` along a leg of the trace, `gap`
 * between two legs (held at the last position of the earlier leg), `join`
 * between the last trace position and the live position, `end` held at the
 * last trace position.
 */
export type ScrubPhase = "leg" | "gap" | "join" | "end";

export interface ScrubSample {
  phase: ScrubPhase;
  /** The drawn position: degrees, feet and knots. */
  position: Position;
  /** True on the ground (or with no known altitude). */
  ground: boolean;
}

/** The live position of the tracked aircraft at live time t. */
export interface LiveEnd {
  t: number;
  position: Position;
}

// Knots of each leg, made once per leg.
const legKnots = new WeakMap<TraceLeg, Knot[]>();
function knotsOf(leg: TraceLeg): Knot[] {
  let ks = legKnots.get(leg);
  if (!ks) {
    ks = leg.t.map((t, i) => {
      const alt = leg.alt[i];
      // Like the drawn path: on the ground or without altitude means surface.
      const ground = leg.gnd[i] || alt === null;
      return toKnot(
        {
          t,
          lat: leg.lat[i],
          lon: leg.lon[i],
          alt: ground ? 0 : Math.max(0, alt),
          gs: leg.gs[i],
          trk: leg.trk[i],
          vr: null,
        },
        0,
      );
    });
    legKnots.set(leg, ks);
  }
  return ks;
}

const isGround = (leg: TraceLeg, i: number) =>
  leg.gnd[i] || leg.alt[i] === null;

function pose(pos: Vec3, vel: Vec3, altM: number, heading: number): Position {
  const [lat, lon] = toLatLon(pos);
  const speed = norm(vel);
  return {
    lat,
    lon,
    altitude: altM * FEET_PER_METRE,
    heading: speed > 1e-3 ? track(pos, vel) : heading,
    speed: speed * KNOTS_PER_MPS,
  };
}

/** Held at point i of a leg: its reported track and speed. */
function hold(leg: TraceLeg, i: number, phase: ScrubPhase): ScrubSample {
  const k = knotsOf(leg)[i];
  const prev = knotsOf(leg)[i - 1];
  const heading =
    leg.trk[i] ??
    (prev
      ? interpolateHeading(prev, k)
      : (leg.trk.find((x) => x !== null) ?? 0));
  const [lat, lon] = toLatLon(k.p);
  const gs = leg.gs[i];
  return {
    phase,
    position: {
      lat,
      lon,
      altitude: k.alt * FEET_PER_METRE,
      heading,
      ...(gs === null ? {} : { speed: gs * KNOTS_PER_MPS }),
    },
    ground: isGround(leg, i),
  };
}

/** Heading at the end of segment a → b. */
function interpolateHeading(a: Knot, b: Knot): number {
  const r = interpolate(a, b, b.t, TRACE_CURVE);
  return norm(r.vel) > 1e-3 ? track(r.pos, r.vel) : 0;
}

/** Index of the last knot at or before t (ks[0].t <= t). */
function before(ks: readonly Knot[], t: number): number {
  let lo = 0,
    hi = ks.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ks[mid].t <= t) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * The aircraft at time t along the trace. Before the first position it is at
 * the first position. Between legs it is held at the last position of the
 * earlier leg. After the last position it moves along the join to `live`
 * (a great circle, linear altitude) when the aircraft is live, otherwise it is
 * held at the last position.
 */
export function sampleTrace(
  trace: Trace,
  t: number,
  live?: LiveEnd,
): ScrubSample {
  const legs = trace.legs;
  for (let l = 0; l < legs.length; l++) {
    const leg = legs[l];
    const ks = knotsOf(leg);
    const first = ks[0];
    const last = ks[ks.length - 1];
    if (t < first.t)
      return l === 0 ? hold(leg, 0, "leg") : gapAfter(legs[l - 1]);
    // The last position of the trace belongs to the live end (join or end).
    if (t > last.t || (l === legs.length - 1 && t === last.t)) continue;
    const i = before(ks, t);
    if (i === ks.length - 1) return hold(leg, i, "leg");
    const a = ks[i],
      b = ks[i + 1];
    const r = interpolate(a, b, t, TRACE_CURVE);
    return {
      phase: "leg",
      position: pose(r.pos, r.vel, r.alt, leg.trk[i] ?? 0),
      ground: isGround(leg, i) && isGround(leg, i + 1),
    };
  }
  const leg = legs[legs.length - 1];
  const ks = knotsOf(leg);
  const last = ks[ks.length - 1];
  if (live && live.t > last.t && t < live.t) {
    const p = live.position;
    const end = toKnot(
      {
        t: live.t,
        lat: p.lat,
        lon: p.lon,
        alt: drawnAltitude(p) / FEET_PER_METRE,
        gs: null,
        trk: null,
        vr: null,
      },
      0,
    );
    // The join's ends have no velocity: its tangents are the secant.
    const r = interpolate({ ...last, v: null }, end, t, TRACE_CURVE);
    return {
      phase: "join",
      position: pose(r.pos, r.vel, r.alt, p.heading),
      ground: false,
    };
  }
  return hold(leg, ks.length - 1, "end");
}

function gapAfter(leg: TraceLeg): ScrubSample {
  return hold(leg, leg.t.length - 1, "gap");
}

/** The last trace position, in feet like the drawn path (ground → 0). */
export function lastTracePoint(trace: Trace): Position {
  const leg = trace.legs[trace.legs.length - 1];
  return hold(leg, leg.t.length - 1, "end").position;
}
