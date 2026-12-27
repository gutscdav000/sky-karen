// Which aircraft may just have flown over the user (F-17): those of the live
// data inside a circle on the ground, ranked. Pure: no I/O, no DOM. It only
// reads aircraft the app already has and never asks for more.
import { EARTH_RADIUS_M, FEET_PER_METRE } from "../../domain/earth.ts";
import type {
  AircraftDetails,
  Flight,
  MotionState,
  Position,
  Telemetry,
} from "../../domain/flight.ts";
import type { BBox } from "../../domain/source.ts";
import {
  angularDistance,
  cross,
  dot,
  fromLatLon,
  normalize,
  track,
  velocity,
  type Vec3,
} from "../../motion/geo.ts";
import { routeCodes } from "../flight-details/format.ts";

export const METRES_PER_MILE = 1609.344;
const FEET_PER_MILE = METRES_PER_MILE * FEET_PER_METRE;
const MPS_PER_KNOT = 1852 / 3600;
const D2R = Math.PI / 180;

/** The radii offered, in statute miles over the ground; the first is the default. */
export const RADII_MI = [25, 50] as const;
export type RadiusMi = (typeof RADII_MI)[number];

/** A location less accurate than the smaller circle says nothing about it. */
export const MAX_ACCURACY_M = RADII_MI[0] * METRES_PER_MILE;

/** The user's location. It stays in this feature's memory. */
export interface Fix {
  lat: number;
  lon: number;
  accuracyM: number;
}

/** A closest approach projected back along the current track: an inference. */
export interface ClosestApproach {
  /** Ground distance from the user then. */
  distanceMi: number;
  /** Seconds before real time (not before the delayed drawn position). */
  agoS: number;
}

export interface Candidate {
  icao24: string;
  callsign: string;
  operator?: string;
  /** ICAO type designator, for example `B738`. */
  typeCode?: string;
  /** Manufacturer and model, for example `Boeing 737-800`; only from loaded details. */
  typeName?: string;
  altitudeFt?: number;
  onGround: boolean;
  /** `EDDF → LEMD`; `?` for an unknown end. */
  route?: string;
  /** Ground distance from the user to the drawn position. */
  distanceMi: number;
  /** Degrees clockwise from north, from the user; undefined right overhead. */
  bearing?: number;
  closest?: ClosestApproach;
  /** `stale` also when the feed flags the last report as too old, or positions are held. */
  motion?: MotionState;
}

/** How long ago a projected approach still counts as "just". */
export const RECENT_S = 300;
/** Below this ground speed, a straight track says nothing. */
const MIN_SPEED_KT = 30;
/** Ranking: each minute since the approach counts like this many miles. */
const MILES_PER_MINUTE_AGO = 1;
/** Ranking: an unknown altitude counts as a high cruise, so it wins nothing. */
const UNKNOWN_ALTITUDE_FT = 45_000;

function closestApproach(
  user: Vec3,
  at: Vec3,
  speedKt: number | undefined,
  heading: number | undefined,
  behindS: number,
): ClosestApproach | undefined {
  if (!(speedKt! >= MIN_SPEED_KT) || !Number.isFinite(heading)) return;
  // The great circle through `at` along the track: at·cos a + along·sin a.
  const along = normalize(velocity(at, 1, heading!));
  const angle = Math.atan2(dot(user, along), dot(user, at));
  const fromDrawnS = (angle * EARTH_RADIUS_M) / (speedKt! * MPS_PER_KNOT);
  const agoS = behindS - fromDrawnS;
  if (agoS < 0 || agoS > RECENT_S) return;
  const off = Math.asin(Math.min(1, Math.abs(dot(user, cross(at, along)))));
  return { distanceMi: (off * EARTH_RADIUS_M) / METRES_PER_MILE, agoS };
}

/**
 * Sort key in miles, lower is likelier: the slant distance now or, if that is
 * less, at the recent projected approach plus a charge for the time since.
 */
function score(c: Candidate): number {
  const ground = Math.min(
    c.distanceMi,
    c.closest
      ? c.closest.distanceMi + (c.closest.agoS / 60) * MILES_PER_MINUTE_AGO
      : Infinity,
  );
  const up = (c.altitudeFt ?? UNKNOWN_ALTITUDE_FT) / FEET_PER_MILE;
  return Math.hypot(ground, up);
}

/** The feed's route if it has both ends, else a complete loaded one, else the known end. */
function routeOf(f: Flight, details?: AircraftDetails): string | undefined {
  const { from, to } = f.meta ?? {};
  if (from && to) return `${from} → ${to}`;
  const complete = routeCodes(f.route ?? details?.route);
  if (complete) return complete;
  return from || to ? `${from ?? "?"} → ${to ?? "?"}` : undefined;
}

export interface NearbyOptions {
  fix: Fix;
  radiusMi: RadiusMi;
  /** Where an aircraft is drawn, and what the feed reports about it. */
  position: (f: Flight) => Position;
  telemetry: (f: Flight) => Telemetry | undefined;
  /** How far the drawn positions are behind real time, seconds. */
  behindS: number;
  /** The positions stand still, waiting for new data: treat all as stale. */
  held?: boolean;
  /** Details already loaded, if any; must not make a request. */
  details?: (icao24: string) => AircraftDetails | undefined;
}

/** More than an aircraft flies while its positions are drawn late (about 2 min), miles. */
const LATE_MI = 50;

export interface Nearby {
  candidates: Candidate[];
  /** Up-to-date aircraft in or near the circle are loaded but not drawn yet. */
  pending: boolean;
}

/**
 * The drawn aircraft inside the circle, likeliest first; aircraft on the
 * ground come last. The order depends only on the data, not on the input order.
 */
export function nearbyAircraft(
  flights: readonly Flight[],
  { fix, radiusMi, position, telemetry, behindS, held, details }: NearbyOptions,
): Nearby {
  const user = fromLatLon(fix.lat, fix.lon);
  const found: { c: Candidate; score: number }[] = [];
  let pending = false;
  for (const f of flights) {
    const p = position(f);
    const at = p.unit ?? fromLatLon(p.lat, p.lon);
    const distanceMi =
      (angularDistance(user, at) * EARTH_RADIUS_M) / METRES_PER_MILE;
    const hidden = (p.opacity ?? 1) <= 0;
    // Written so that an invalid position (NaN) is left out too.
    if (!(distanceMi <= radiusMi + (hidden ? LATE_MI : 0))) continue;
    const report = telemetry(f);
    const onGround = report?.onGround ?? false;
    const motion = held || report?.stale ? "stale" : report?.motion;
    if (hidden) {
      if (motion !== "stale") pending = true;
      continue;
    }
    const altitude = report ? report.altitude : p.altitude;
    const known = p.altitudeKnown !== false && Number.isFinite(altitude);
    const loaded = details?.(f.icao24);
    const c: Candidate = {
      icao24: f.icao24,
      callsign: f.callsign,
      operator: loaded?.operator ?? f.meta?.airline,
      typeCode: loaded?.typeCode ?? f.meta?.model,
      typeName: loaded?.typeName,
      altitudeFt: known ? altitude : undefined,
      onGround,
      route: routeOf(f, loaded),
      distanceMi,
      bearing: distanceMi < 0.01 ? undefined : track(user, at),
      closest:
        onGround || motion === "stale"
          ? undefined
          : closestApproach(
              user,
              at,
              report ? report.speed : p.speed,
              report ? report.track : p.heading,
              behindS,
            ),
      motion,
    };
    found.push({ c, score: score(c) });
  }
  found.sort(
    (a, b) =>
      Number(a.c.onGround) - Number(b.c.onGround) ||
      a.score - b.score ||
      (a.c.icao24 < b.c.icao24 ? -1 : 1),
  );
  return { candidates: found.map(({ c }) => c), pending };
}

/** How much of the circle the loaded live data covers. */
export type Coverage = "full" | "partial" | "none" | "unknown";

/** The angle in radians from a point to the nearest point of a box; 0 inside it. */
function angleToBox({ lat, lon }: Fix, [w, s, e, n]: BBox): number {
  // Below, above or inside: the nearest point has the same longitude.
  if ([-360, 0, 360].some((turn) => lon + turn >= w && lon + turn <= e))
    return Math.max(0, s - lat, lat - n) * D2R;
  // Beside it: on the west or east edge, at a corner or where the edge's
  // meridian comes nearest to the point.
  const at = fromLatLon(lat, lon);
  const angles = [w, e].flatMap((edge) => {
    const nearest =
      Math.atan2(
        Math.sin(lat * D2R),
        Math.cos(lat * D2R) * Math.cos((edge - lon) * D2R),
      ) / D2R;
    return [s, n, ...(nearest > s && nearest < n ? [nearest] : [])].map((y) =>
      angularDistance(at, fromLatLon(y, edge)),
    );
  });
  return Math.min(...angles);
}

/** `box` is the area of the loaded data: null for the world, undefined if not known. */
export function circleCoverage(
  box: BBox | null | undefined,
  fix: Fix,
  radiusMi: RadiusMi,
): Coverage {
  if (box === undefined) return "unknown";
  if (box === null) return "full";
  const r = (radiusMi * METRES_PER_MILE) / EARTH_RADIUS_M;
  const dLat = r / D2R;
  const south = fix.lat - dLat;
  const north = fix.lat + dLat;
  // Over a pole the circle has every longitude.
  const pole = south <= -90 || north >= 90;
  const dLon = pole
    ? 180
    : Math.asin(Math.sin(r) / Math.cos(fix.lat * D2R)) / D2R;
  const west = fix.lon - dLon;
  const east = fix.lon + dLon;
  const allLon = box[0] <= -180 && box[2] >= 180;
  if (
    (allLon || (west >= box[0] && east <= box[2])) &&
    Math.max(-90, south) >= box[1] &&
    Math.min(90, north) <= box[3]
  )
    return "full";
  return angleToBox(fix, box) <= r ? "partial" : "none";
}
