// The route line of the selected live flight: what to draw, from its route
// and its trace. Pure: no three.js, no DOM.
import type { AirPoint, Position, Route } from "../../domain/flight.ts";
import { drawnAltitude } from "../../domain/ground.ts";
import type { Trace, TraceLeg, TraceResult } from "../../domain/trace.ts";
import {
  densify,
  legPoints,
  type PathPoint,
} from "../../rendering/trace/path.ts";

/**
 * How the part behind the aircraft is drawn:
 * - `flown`: the trace's ongoing leg, solid, then a dim join to the aircraft;
 * - `estimate`: no usable trace: a dim great circle from the origin;
 * - `pending`: the trace is loading: nothing behind the aircraft yet;
 * - `tracked`: flight mode draws the day's trace already: nothing more.
 * Every kind draws the dashed line ahead to the destination and both airports.
 */
export type RouteLineKind = "flown" | "estimate" | "pending" | "tracked";

/** The static part of the route line, for one selected aircraft. */
export interface RoutePlan {
  icao24: string;
  route: Route;
  kind: RouteLineKind;
  /** `flown` only: the flown leg's drawn points, departure first. */
  flown?: readonly PathPoint[];
}

/** A great-circle segment, both ends with altitude. */
export interface Segment {
  from: AirPoint;
  to: AirPoint;
}

/** The parts that follow the aircraft, recomputed every frame. */
export interface RouteSegments {
  /** Solid and dim: from the flown leg's end, or the origin, to the aircraft. */
  behind?: Segment;
  /** Dashed: from the aircraft to the destination airport. */
  ahead: Segment;
}

/**
 * The leg of the current flight: the last leg, if it may still be in
 * progress and has at least two points. A finished last leg is an earlier
 * flight, so it does not count.
 */
export function flownLeg(trace: Trace): TraceLeg | undefined {
  const leg = trace.legs[trace.legs.length - 1];
  return leg?.ongoing && leg.t.length >= 2 ? leg : undefined;
}

/**
 * What to draw for the selected aircraft. No route (unknown or not loaded
 * yet) draws nothing. `trace` is the trace request's answer, undefined while
 * it loads; `tracked` is true in flight mode for the tracked aircraft.
 */
export function routePlan(input: {
  icao24: string;
  route: Route | null | undefined;
  trace: TraceResult | undefined;
  tracked: boolean;
}): RoutePlan | undefined {
  const { icao24, route, trace, tracked } = input;
  if (!route) return undefined;
  if (tracked) return { icao24, route, kind: "tracked" };
  if (!trace) return { icao24, route, kind: "pending" };
  const leg = trace.kind === "found" ? flownLeg(trace.trace) : undefined;
  if (!leg) return { icao24, route, kind: "estimate" };
  return { icao24, route, kind: "flown", flown: densify(legPoints(leg)) };
}

const ground = ([lon, lat]: readonly [number, number]): AirPoint => ({
  lon,
  lat,
  altitude: 0,
});

/** The segments to draw with the aircraft at `at`; they end where it is drawn. */
export function routeSegments(
  plan: RoutePlan,
  at: AirPoint & Pick<Position, "surface">,
): RouteSegments {
  const here = { lon: at.lon, lat: at.lat, altitude: drawnAltitude(at) };
  const ahead = { from: here, to: ground(plan.route.to.point) };
  const last = plan.flown?.[plan.flown.length - 1];
  if (plan.kind === "flown" && last) {
    const { lon, lat, altitude } = last;
    return { behind: { from: { lon, lat, altitude }, to: here }, ahead };
  }
  if (plan.kind === "estimate")
    return { behind: { from: ground(plan.route.from.point), to: here }, ahead };
  return { ahead };
}
