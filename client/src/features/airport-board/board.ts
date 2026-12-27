// The airport board's data (F-18): the tracked aircraft inbound to one
// airport, and the departures that were observed there. Pure: no I/O, no DOM.
// It only reads aircraft the app already has and never asks for more.
//
// Two seams are for later sources. A `Movement` is an observed event, so a
// takeoff and landing feed (F-21) can replace `DepartureLog`. A `BoardTime`
// names its basis, so a schedule provider can add its own times.
import { EARTH_RADIUS_M } from "../../domain/earth.ts";
import { airlineDesignator } from "../../domain/category.ts";
import type {
  AircraftDetails,
  Airport,
  Flight,
  Position,
  Telemetry,
} from "../../domain/flight.ts";
import { OPERATORS } from "../../domain/operators.ts";
import { angularDistance, fromLatLon, track } from "../../motion/geo.ts";
import { airportByCode, airportCodes } from "../flight-search/airports.ts";

const MPS_PER_KNOT = 1852 / 3600;

/** Below this ground speed, distance over speed says nothing. */
const MIN_SPEED_KT = 60;
/**
 * An aircraft that still climbs this far out will fly at least this fast.
 * Farther out than `EN_ROUTE_M` it also has to fly toward the airport.
 */
const CRUISE_MPS = 200;
const CRUISE_M = 300_000;
const EN_ROUTE_M = 150_000;
/**
 * Near the airport aircraft slow down and leave the direct path: they lose
 * `APPROACH_DELAY_S` over the last `APPROACH_M`. Fitted to 72 observed
 * landings at 4 airports (F-18).
 */
const APPROACH_DELAY_S = 12 * 60;
const APPROACH_M = 120_000;

/** On the ground this close to the airport's reference point is at it. */
const AT_AIRPORT_M = 6_000;
/** A climb this close and this low started at the airport. */
const CLIMB_OUT_M = 40_000;
const CLIMB_OUT_FT = 15_000;
const CLIMB_FPM = 300;
/**
 * A sighting on the ground is evidence of a takeoff for this long. In a longer
 * gap (another airport on the board, a hidden page, no reports) the aircraft
 * can fly away and come back.
 */
const GROUND_EVIDENCE_S = 5 * 60;
/** `coverage` counts the aircraft in this circle. */
export const NEAR_M = 100_000;

/** A time on the board, Unix seconds, and where it comes from. */
export interface BoardTime {
  atS: number;
  basis: "estimated";
}

/** An observed movement of one flight at one airport. */
export interface Movement {
  icao24: string;
  callsign: string;
  kind: "departure";
  /** When the evidence was seen, Unix seconds: the takeoff was before it. */
  atS: number;
  /**
   * `ground-to-air`: seen on the ground at the airport, then airborne near
   * it. `climb-out`: seen climbing away low and near the airport, on a route
   * from it.
   */
  basis: "ground-to-air" | "climb-out";
}

export interface BoardRow {
  icao24: string;
  callsign: string;
  operator?: string;
  type?: string;
  /** The other end of the route; undefined when it is unknown. */
  other?: Airport;
  /** The last report is too old, or positions are held. */
  stale: boolean;
}

export interface InboundRow extends BoardRow {
  /** Undefined when it cannot be estimated. */
  eta?: BoardTime;
  /** Along the great circle to the airport. */
  distanceM: number;
}

export interface DepartureRow extends BoardRow {
  seen: Pick<Movement, "atS" | "basis">;
}

export interface Board {
  /** The soonest first; without an ETA last, by distance. */
  inbound: InboundRow[];
  /** The latest first. */
  departures: DepartureRow[];
  /** What the lists leave out. */
  coverage: {
    /** Airborne aircraft within `NEAR_M`. */
    near: number;
    /** Of these, how many have no complete known route. */
    nearWithoutRoute: number;
    /** Airborne on a route from here, but nobody saw them depart. */
    unobservedDepartures: number;
  };
}

export interface BoardInput {
  airport: Airport;
  flights: readonly Flight[];
  /** Where an aircraft is, and what the feed reports about it. */
  position: (f: Flight) => Position;
  telemetry: (f: Flight) => Telemetry | undefined;
  /** The time of these positions, Unix seconds. */
  atS: number;
  /** The positions stand still, waiting for new data: treat all as stale. */
  held?: boolean;
  /** Details already loaded, if any; must not make a request. */
  details?: (icao24: string) => AircraftDetails | undefined;
}

/**
 * Seconds to land for an aircraft `distanceM` away at `speedMps` over the
 * ground: the direct flight, plus the delay that builds up on the approach.
 */
export function etaSeconds(distanceM: number, speedMps: number): number {
  const approach = Math.min(distanceM, APPROACH_M) / APPROACH_M;
  return distanceM / speedMps + APPROACH_DELAY_S * approach;
}

/** The feed's route if it has both ends, else the loaded one. */
function routeEnds(f: Flight, details?: AircraftDetails) {
  const { from, to } = f.meta ?? {};
  if (from && to) return { from, to };
  const route = f.route ?? details?.route;
  return route && { from: route.from.code, to: route.to.code };
}

/**
 * How this airport is in the route: its end, its start, or neither. The feed
 * has only the first and the last airport of a flight number. If both are this
 * one (out and back), only the direction of flight tells the legs apart. One
 * low near the airport that does not climb can fly away from it on approach.
 */
function legOf(
  route: { from: string; to: string } | null | undefined,
  codes: ReadonlySet<string>,
  s: Sighting,
): "inbound" | "outbound" | undefined {
  if (!route) return undefined;
  const from = codes.has(route.from);
  if (!codes.has(route.to)) return from ? "outbound" : undefined;
  if (!from || s.off! <= 90) return "inbound";
  const approach =
    s.distanceM <= EN_ROUTE_M &&
    s.altitudeFt! < CLIMB_OUT_FT &&
    !(s.climbFpm! > CLIMB_FPM);
  return approach ? "inbound" : "outbound";
}

const airportOf = (code: string): Airport =>
  airportByCode(code) ?? { code, city: code, point: [NaN, NaN] };

/** One aircraft as the board sees it. */
function sighting(f: Flight, input: BoardInput) {
  const p = input.position(f);
  const report = input.telemetry(f);
  const [lon, lat] = input.airport.point;
  const field = fromLatLon(lat, lon);
  const at = p.unit ?? fromLatLon(p.lat, p.lon);
  const heading = report ? report.track : p.heading;
  /** Degrees between the track and the direction to the airport, 0 to 180. */
  const off =
    heading === undefined
      ? undefined
      : Math.abs(((track(at, field) - heading + 540) % 360) - 180);
  return {
    distanceM: angularDistance(at, field) * EARTH_RADIUS_M,
    off,
    altitudeFt: report ? report.altitude : p.altitude,
    speedKt: report ? report.speed : p.speed,
    climbFpm: report ? report.verticalRate : p.verticalRate,
    onGround: report?.onGround ?? false,
    stale: !!input.held || !!report?.stale || report?.motion === "stale",
  };
}
type Sighting = ReturnType<typeof sighting>;

/**
 * On its way back from the trip that began with an observed departure. Near
 * the airport, a departure can turn toward it, but does not descend.
 */
const isBack = (leg: ReturnType<typeof legOf>, s: Sighting) =>
  leg === "inbound" && (s.distanceM > EN_ROUTE_M || s.climbFpm! < -CLIMB_FPM);

function etaOf(s: Sighting, atS: number): BoardTime | undefined {
  if (s.stale || !(s.speedKt! >= MIN_SPEED_KT)) return;
  // Written so that an unknown track does not count as flying away.
  if (s.distanceM > EN_ROUTE_M && s.off! > 90) return;
  const speed = s.speedKt! * MPS_PER_KNOT;
  const climbing = s.climbFpm! > CLIMB_FPM && s.distanceM > CRUISE_M;
  const mps = climbing ? Math.max(speed, CRUISE_MPS) : speed;
  return { atS: atS + etaSeconds(s.distanceM, mps), basis: "estimated" };
}

function rowOf(
  f: Flight,
  s: Sighting,
  other: string | undefined,
  details?: AircraftDetails,
): BoardRow {
  return {
    icao24: f.icao24,
    callsign: f.callsign,
    operator:
      details?.operator ??
      f.meta?.airline ??
      OPERATORS.get(airlineDesignator(f) ?? "")?.name,
    type: details?.typeName ?? details?.typeCode ?? f.meta?.model,
    other: other === undefined ? undefined : airportOf(other),
    stale: s.stale,
  };
}

const byId = (a: BoardRow, b: BoardRow) => (a.icao24 < b.icao24 ? -1 : 1);

/**
 * The board of `input.airport`. `departures` are the movements observed
 * there, for example `DepartureLog.at`. The order depends only on the data.
 */
export function airportBoard(
  input: BoardInput,
  departures: readonly Movement[],
): Board {
  const codes = new Set([
    input.airport.code,
    ...airportCodes(input.airport.code),
  ]);
  const departed = new Map(departures.map((m) => [m.icao24, m]));
  const board: Board = {
    inbound: [],
    departures: [],
    coverage: { near: 0, nearWithoutRoute: 0, unobservedDepartures: 0 },
  };
  const { coverage } = board;
  for (const f of input.flights) {
    const s = sighting(f, input);
    if (s.onGround) continue;
    const details = input.details?.(f.icao24);
    const route = routeEnds(f, details);
    if (s.distanceM <= NEAR_M) {
      coverage.near++;
      if (!route) coverage.nearWithoutRoute++;
    }
    const leg = legOf(route, codes, s);
    // The other end; unknown for out and back.
    const other = [route?.from, route?.to].find((c) => c && !codes.has(c));
    const seen = departed.get(f.icao24);
    if (seen?.callsign === f.callsign) {
      const { atS, basis } = seen;
      board.departures.push({
        ...rowOf(f, s, leg === "outbound" ? other : undefined, details),
        seen: { atS, basis },
      });
    } else if (leg === "inbound")
      board.inbound.push({
        ...rowOf(f, s, other, details),
        eta: etaOf(s, input.atS),
        distanceM: s.distanceM,
      });
    else if (leg === "outbound") coverage.unobservedDepartures++;
  }
  board.inbound.sort(
    (a, b) =>
      Number(!a.eta) - Number(!b.eta) ||
      (a.eta && b.eta ? a.eta.atS - b.eta.atS : a.distanceM - b.distanceM) ||
      byId(a, b),
  );
  board.departures.sort((a, b) => b.seen.atS - a.seen.atS || byId(a, b));
  return board;
}

/** What the log knows about one airport. */
interface AirportLog {
  /** The aircraft last seen on the ground there, and when, Unix seconds. */
  parked: Map<string, number>;
  departed: Map<string, Movement>;
}

/**
 * Observes departures while a board is open: a route from the airport alone
 * is no evidence that the aircraft took off there. A departure ends when the
 * aircraft lands, leaves the feed, changes its callsign or is on its way back.
 */
export class DepartureLog {
  private readonly airports = new Map<string, AirportLog>();

  /** The departures observed at `airport`. */
  at(airport: Airport): Movement[] {
    return [...(this.airports.get(airport.code)?.departed.values() ?? [])];
  }

  observe(input: BoardInput): void {
    const { code } = input.airport;
    let log = this.airports.get(code);
    if (!log)
      this.airports.set(
        code,
        (log = { parked: new Map(), departed: new Map() }),
      );
    const codes = new Set([code, ...airportCodes(code)]);
    const present = new Set<string>();
    for (const f of input.flights) {
      const { icao24, callsign } = f;
      present.add(icao24);
      const s = sighting(f, input);
      const route = routeEnds(f, input.details?.(icao24));
      // For good: on the approach it looks like a departure again.
      if (
        log.departed.get(icao24)?.callsign !== callsign ||
        isBack(legOf(route, codes, s), s)
      )
        log.departed.delete(icao24);
      if (s.stale) continue;
      if (s.onGround) {
        log.departed.delete(icao24);
        if (s.distanceM <= AT_AIRPORT_M) log.parked.set(icao24, input.atS);
        else log.parked.delete(icao24);
        continue;
      }
      const parkedS = log.parked.get(icao24);
      log.parked.delete(icao24);
      const parked =
        parkedS !== undefined && input.atS - parkedS <= GROUND_EVIDENCE_S;
      if (s.distanceM > CLIMB_OUT_M || log.departed.has(icao24)) continue;
      const climbOut =
        !!route &&
        codes.has(route.from) &&
        s.altitudeFt! <= CLIMB_OUT_FT &&
        s.climbFpm! >= CLIMB_FPM &&
        s.off! > 90;
      if (parked || climbOut)
        log.departed.set(icao24, {
          icao24,
          callsign,
          kind: "departure",
          atS: input.atS,
          basis: parked ? "ground-to-air" : "climb-out",
        });
    }
    // An aircraft that left the feed may come back on another flight.
    for (const known of [log.parked, log.departed])
      for (const id of known.keys()) if (!present.has(id)) known.delete(id);
  }
}
