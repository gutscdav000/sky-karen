import type { Category } from "./category.ts";
import type { EmergencyCode } from "./emergency.ts";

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
  /**
   * Live sources only: false when the last report had no altitude. `altitude`
   * then holds the last known one, or 0, and is not shown. Missing means known.
   */
  altitudeKnown?: boolean;
  /**
   * Live sources only: 1 while the aircraft is on the ground, between 0 and 1
   * between a report in the air and one on the ground. Missing means unknown.
   * `altitude` stays above mean sea level: draw at `drawnAltitude`.
   */
  surface?: number;
  /** Live sources only: the vertical trend in feet per minute. */
  verticalRate?: number;
  /**
   * Live sources only: `interpolated` between reports, `predicted` past the
   * last report (dead reckoning), `stale` when the data ran out.
   */
  phase?: "interpolated" | "predicted" | "stale";
  /**
   * Live sources only: lat and lon as a unit vector, z through the north pole
   * and x through 0° N 0° E. Lets the globe place the aircraft without
   * trigonometry.
   */
  unit?: readonly [number, number, number];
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
  /** A model name, or from a live source the ICAO type designator. */
  model?: string;
  /** Only from a source that knows it; else `categoryOf` derives it. */
  category?: Category;
  /** Live sources only: ICAO code of the departure airport, for example `EDDF`. */
  from?: string;
  /** Live sources only: ICAO code of the arrival airport. */
  to?: string;
}

/** How a position source located the aircraft. */
export type PositionSource = "ADS-B" | "ASTERIX" | "MLAT" | "FLARM";

/**
 * How the drawn position relates to the reports: `interpolated` between two
 * reports, `predicted` by dead reckoning past the last one, `stale` held in
 * place while it fades out.
 */
export type MotionState = "interpolated" | "predicted" | "stale";

/** Live sources only: what the feed reports about one aircraft at time t. Every field may be missing. */
export interface Telemetry {
  /** Feet above mean sea level, if the last report had an altitude. */
  altitude?: number;
  onGround?: boolean;
  /** Ground speed in knots. */
  speed?: number;
  /** True track in degrees, if the last report had one. */
  track?: number;
  /** Vertical rate in feet per minute; positive is a climb. */
  verticalRate?: number;
  positionSource?: PositionSource;
  motion?: MotionState;
  /**
   * The feed flags the last report as too old. `motion` can still be
   * `predicted` then: it follows the delayed drawn position.
   */
  stale?: boolean;
}

/** Static details of one aircraft from a lookup by ICAO 24-bit address. */
export interface AircraftDetails {
  registration?: string;
  /** ICAO type designator, for example `A320`. */
  typeCode?: string;
  /** Manufacturer and model, for example `Airbus A320-214`. */
  typeName?: string;
  operator?: string;
  /** The current route, or null when it is unknown. */
  route: Route | null;
  /** Data sources to credit, for example `ADSB.lol`. */
  sources: readonly string[];
}

/**
 * The result of a details lookup: `found`, `unknown` when the source knows
 * no aircraft with this address, or `unavailable` when the lookup failed.
 */
export type DetailsResult =
  | { kind: "found"; details: AircraftDetails }
  | { kind: "unknown" }
  | { kind: "unavailable"; message: string };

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
  /**
   * Live sources only: the transponder code (squawk) of the last report, four
   * octal digits. Missing if none was reported or the data is stale.
   */
  squawk?: string;
  /** `squawk`, if it is an emergency code: the renderers mark the aircraft. */
  emergency?: EmergencyCode;
  position(t: number): Position;
  /**
   * Flight mode only: true when `position` is the recorded position at the
   * scrubbed time of the aircraft's trace, not the live motion model's.
   * Chase draws it as it is, with no smoothing, so it stays on its history line.
   */
  scrubbed?: boolean;
  /** Live sources only: the reported state at time t, for the details card. */
  telemetry?(t: number): Telemetry;
}

/**
 * Live sources only: every drawn aircraft at one time as flat arrays, one
 * slot per aircraft, so a renderer can place thousands of aircraft without a
 * `Position` object each. The source reuses it: read it before the next frame.
 */
export interface FleetFrame {
  /**
   * The slot of flight f; -1 when f belongs to this source but is not drawn
   * at this time; undefined when f does not belong to this source.
   */
  slotOf(f: Flight): number | undefined;
  /** As `Position.unit`: x, y, z per slot. */
  readonly unit: Float64Array;
  /** Metres above mean sea level. */
  readonly altitudeM: Float64Array;
  /** As `Position.surface`. */
  readonly surface: Float64Array;
  /** As `Position.heading`, in degrees. */
  readonly heading: Float64Array;
  /** As `Position.opacity`. */
  readonly opacity: Float64Array;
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
