// Pure geometry and colour of a trace path (flight mode). No three.js, no DOM.
import type { AirPoint, Point } from "../../domain/flight.ts";
import type { Trace, TraceLeg } from "../../domain/trace.ts";
import { FEET_PER_METRE } from "../../domain/earth.ts";
import {
  angularDistance,
  fromLatLon,
  toLatLon,
  type Vec3,
} from "../../motion/geo.ts";

const rad = Math.PI / 180;

/** One drawn point of a trace: degrees and feet, like AirPoint. */
export interface PathPoint extends AirPoint {
  /** True on the ground or when the altitude is unknown: drawn on the surface. */
  ground: boolean;
}

/**
 * The points of one leg. A point on the ground or without an altitude lies on
 * the surface (altitude 0) and gets the neutral colour.
 */
export function legPoints(leg: TraceLeg): PathPoint[] {
  return leg.t.map((_, i) => {
    const alt = leg.alt[i];
    const ground = leg.gnd[i] || alt === null;
    return {
      lon: leg.lon[i],
      lat: leg.lat[i],
      altitude: ground ? 0 : Math.max(0, alt * FEET_PER_METRE),
      ground,
    };
  });
}

const unit = ([lon, lat]: Point): Vec3 => fromLatLon(lat, lon);
const lonLat = (v: Vec3): Point => {
  const [lat, lon] = toLatLon(v);
  return [lon, lat];
};

/** Great-circle distance between two points, degrees. */
export function arcDeg(a: Point, b: Point): number {
  return angularDistance(unit(a), unit(b)) / rad;
}

/** The point a fraction f along the great circle from a to b. */
export function slerp(a: Point, b: Point, f: number): Point {
  const u = unit(a),
    v = unit(b);
  const omega = angularDistance(u, v);
  if (omega < 1e-9) return a;
  const s = Math.sin(omega);
  const ka = Math.sin((1 - f) * omega) / s,
    kb = Math.sin(f * omega) / s;
  return lonLat([
    ka * u[0] + kb * v[0],
    ka * u[1] + kb * v[1],
    ka * u[2] + kb * v[2],
  ]);
}

/**
 * Insert points along the great circle wherever two neighbours are more than
 * `maxStepDeg` apart, so a straight 3D segment never cuts into the globe and
 * a gap in the reports still follows the surface. Altitude is linear between
 * neighbours; an inserted point is on the ground only if both are.
 */
export function densify(points: readonly PathPoint[], maxStepDeg = 0.5) {
  const out: PathPoint[] = [];
  for (let i = 0; i < points.length; i++) {
    const b = points[i];
    if (i > 0) {
      const a = points[i - 1];
      const steps = Math.ceil(
        arcDeg([a.lon, a.lat], [b.lon, b.lat]) / maxStepDeg,
      );
      for (let k = 1; k < steps; k++) {
        const f = k / steps;
        const [lon, lat] = slerp([a.lon, a.lat], [b.lon, b.lat], f);
        out.push({
          lon,
          lat,
          altitude: a.altitude + (b.altitude - a.altitude) * f,
          ground: a.ground && b.ground,
        });
      }
    }
    out.push(b);
  }
  return out;
}

/**
 * `n + 1` points along the great circle from a to b, both ends included, with
 * a linear altitude: the join from the last trace position to the live one.
 */
export function joinPoints(a: AirPoint, b: AirPoint, n = 48): PathPoint[] {
  return Array.from({ length: n + 1 }, (_, k) => {
    const f = k / n;
    const [lon, lat] = slerp([a.lon, a.lat], [b.lon, b.lat], f);
    return {
      lon,
      lat,
      altitude: a.altitude + (b.altitude - a.altitude) * f,
      ground: false,
    };
  });
}

/** Longitude in [-180, 180). */
const wrapLon = (lon: number) => ((((lon + 180) % 360) + 360) % 360) - 180;

/**
 * Split a path where it crosses the antimeridian, for flat maps. Each run stays
 * on one side; at a crossing, both runs end on ±180 at the interpolated
 * latitude and altitude. A step is taken the short way round the globe.
 */
export function splitAntimeridian(points: readonly PathPoint[]): PathPoint[][] {
  const runs: PathPoint[][] = [];
  let run: PathPoint[] = [];
  for (const raw of points) {
    const p = { ...raw, lon: wrapLon(raw.lon) };
    const prev = run[run.length - 1];
    if (prev && Math.abs(p.lon - prev.lon) > 180) {
      // Cross from prev.lon to ±180, then from ∓180 to p.lon.
      const east = prev.lon > 0;
      const edge = east ? 180 : -180;
      const dPrev = Math.abs(edge - prev.lon);
      const dNext = Math.abs(-edge - p.lon);
      const f = dPrev + dNext === 0 ? 0.5 : dPrev / (dPrev + dNext);
      const cross = {
        lat: prev.lat + (p.lat - prev.lat) * f,
        altitude: prev.altitude + (p.altitude - prev.altitude) * f,
        ground: prev.ground && p.ground,
      };
      run.push({ ...cross, lon: edge });
      runs.push(run);
      run = [{ ...cross, lon: -edge }];
    }
    run.push(p);
  }
  if (run.length) runs.push(run);
  return runs;
}

/** RGB, 0..1 per channel. */
export type Rgb = [number, number, number];

/** Neutral colour of points on the ground or without altitude. */
export const GROUND_COLOR: Rgb = [0.62, 0.67, 0.73];

/**
 * Altitude ramp, feet. Bright, saturated stops that read on every dark globe
 * and map style, and differ from the route colours (cyan, amber).
 */
export const ALTITUDE_STOPS: readonly (readonly [number, Rgb])[] = [
  [0, [0.29, 0.87, 0.5]], // green: climb-out and approach
  [10000, [0.98, 0.8, 0.08]], // yellow
  [25000, [0.98, 0.44, 0.52]], // rose
  [40000, [0.91, 0.47, 0.98]], // fuchsia: cruise
];

/** Colour of a point: the altitude ramp, or neutral on the ground. */
export function altitudeColor(
  point: Pick<PathPoint, "altitude" | "ground">,
): Rgb {
  if (point.ground) return GROUND_COLOR;
  const ft = point.altitude;
  const stops = ALTITUDE_STOPS;
  if (ft <= stops[0][0]) return stops[0][1];
  for (let i = 1; i < stops.length; i++) {
    const [hi, top] = stops[i];
    if (ft > hi) continue;
    const [lo, bottom] = stops[i - 1];
    const f = (ft - lo) / (hi - lo);
    return [0, 1, 2].map((c) => bottom[c] + (top[c] - bottom[c]) * f) as Rgb;
  }
  return stops[stops.length - 1][1];
}

/** `rgb(…)` of a colour, for a 2D canvas. */
export const cssColor = ([r, g, b]: Rgb) =>
  `rgb(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)})`;

/** The drawn points of every leg of a trace; legs with fewer than 2 points are dropped. */
export function tracePaths(trace: Trace): PathPoint[][] {
  return trace.legs
    .map((leg) => densify(legPoints(leg)))
    .filter((points) => points.length >= 2);
}

/** What the camera fits when a trace is shown. */
export interface PathFrame {
  /** The middle of all legs: the normalised mean of their surface points. */
  center: AirPoint;
  /** A sample of the path (at most `max` points) to fit on screen. */
  points: AirPoint[];
  /** Largest great-circle distance from the center to a point, degrees. */
  radiusDeg: number;
}

/** The bounds of all legs together, for camera framing. */
export function pathFrame(
  paths: readonly (readonly PathPoint[])[],
  max = 256,
): PathFrame {
  const all = paths.flat();
  const sum: [number, number, number] = [0, 0, 0];
  for (const p of all) {
    const u = unit([p.lon, p.lat]);
    sum[0] += u[0];
    sum[1] += u[1];
    sum[2] += u[2];
  }
  // Points spread round the whole globe have no middle: fall back to the first.
  const [lon, lat] =
    Math.hypot(...sum) < 1e-6 * all.length
      ? [all[0].lon, all[0].lat]
      : lonLat(sum);
  const step = Math.max(1, Math.ceil(all.length / max));
  const points = all.filter((_, i) => i % step === 0 || i === all.length - 1);
  let radiusDeg = 0;
  for (const p of all)
    radiusDeg = Math.max(radiusDeg, arcDeg([lon, lat], [p.lon, p.lat]));
  return {
    center: { lon, lat, altitude: 0 },
    points: points.map(({ lon, lat, altitude }) => ({ lon, lat, altitude })),
    radiusDeg,
  };
}

/**
 * The altitude ramp as a CSS `linear-gradient`, left to right from the lowest
 * stop to the highest, each stop at its share of the range: the legend's bar
 * matches altitudeColor, which is linear in feet between stops.
 */
export function altitudeGradient(direction = "to right"): string {
  const stops = ALTITUDE_STOPS;
  const lo = stops[0][0],
    span = stops[stops.length - 1][0] - lo;
  const parts = stops.map(
    ([ft, rgb]) =>
      `${cssColor(rgb)} ${+(((ft - lo) / span) * 100).toFixed(2)}%`,
  );
  return `linear-gradient(${direction}, ${parts.join(", ")})`;
}
