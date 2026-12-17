/** Longitude and latitude in degrees. */
export type Point = [number, number];

/** A point in the air: degrees and feet above mean sea level. */
export interface AirPoint {
  lon: number;
  lat: number;
  altitude: number;
}

/** Where an aircraft is at one instant. */
export interface Position extends AirPoint {
  /** True track over the ground, in degrees clockwise from north. */
  heading: number;
  /** Ground speed in knots, if the source knows it. */
  speed?: number;
  /**
   * Live sources only: 0..1. Below 1 while an aircraft fades in, or fades out
   * because its data is stale. Missing means fully visible.
   */
  opacity?: number;
  /** Live sources only: the vertical trend in feet per minute. */
  verticalRate?: number;
  /**
   * Live sources only: `interpolated` between reports, `predicted` past the
   * last report (dead reckoning), `stale` when the data ran out.
   */
  phase?: "interpolated" | "predicted" | "stale";
}

export interface Airport {
  code: string;
  city: string;
  point: Point;
}

export interface Route {
  from: Airport;
  to: Airport;
}

export interface FlightMeta {
  airline?: string;
  model?: string;
}

/**
 * The planned path from departure to arrival. Only sources that know the
 * whole trajectory provide one; renderers draw a route line only from a plan.
 */
export interface FlightPlan {
  /** The point at a fraction of the plan: 0 is departure, 1 is arrival. */
  at(fraction: number): AirPoint;
  /** The fraction of the plan flown at time t, in [0, 1). */
  progress(t: number): number;
}

/**
 * One aircraft, independent of its data source. Time t is in the source's
 * clock, in seconds.
 */
export interface Flight {
  /** ICAO 24-bit transponder address, six lowercase hex digits. */
  icao24: string;
  callsign: string;
  meta?: FlightMeta;
  route?: Route | null;
  plan?: FlightPlan;
  position(t: number): Position;
}

/** Sample a plan with n + 1 evenly spaced points, both endpoints included. */
export function samplePlan(plan: FlightPlan, n: number): AirPoint[] {
  return Array.from({ length: n + 1 }, (_, i) => plan.at(i / n));
}

/**
 * The points that frame a flight on screen: its sampled plan, or only its
 * position at time t when the source has no plan.
 */
export function flightTrack(f: Flight, t: number, n = 200): AirPoint[] {
  return f.plan ? samplePlan(f.plan, n) : [f.position(t)];
}
