// Takeoffs and landings (F-21), from the ground flag of successive reports of
// one aircraft. Pure: the caller passes each report and the server's time.
//
// An event needs two observed states: a report in the air and a later one on
// the ground, or the reverse. An aircraft that only disappears or appears
// raises nothing. The first report, and the first after a gap or a server
// restart, is the baseline: it raises nothing either.
//
// A single odd flag is common near the ground, so a change counts when one of
// these confirms it:
// - the speed changed with it, from flying to taxiing or the reverse;
// - the next report says the same.
import type { Airport } from "../../domain/flight.ts";
import type { AircraftReport } from "../../domain/source.ts";
import { nearestAirport } from "../flight-search/airports.ts";

/**
 * Seconds between two reports after which nothing is concluded from them. An
 * aircraft out of view is asked for every 5 minutes: one missed answer is no
 * gap, two are.
 */
export const GAP_S = 11 * 60;
/** Seconds: an older report says too little about now. */
export const MAX_AGE_S = 3 * 60;
/** Knots: slower is taxiing or parked, faster is flying (or on the runway). */
const TAXI_MAX_KT = 40;
const FLY_MIN_KT = 60;

export interface GroundEvent {
  kind: "takeoff" | "landing";
  icao24: string;
  callsign?: string;
  /** When the first report after the change was made, Unix seconds. */
  t: number;
  /** Where; undefined when the reports do not say. */
  airport?: Airport;
}

interface Track {
  /** The last report that agrees with the known state. */
  known: AircraftReport;
  /** Newer, says the opposite, and waits for a second one. */
  change?: AircraftReport;
}

export class GroundDetector {
  private readonly tracks = new Map<string, Track>();
  private readonly epochs = new Map<string, number>();

  /** The epoch of an update of `feed`. A smaller one starts everything again. */
  epoch(feed: string, epoch: number): void {
    if (epoch < (this.epochs.get(feed) ?? 0)) {
      this.tracks.clear();
      this.epochs.clear();
    }
    this.epochs.set(feed, epoch);
  }

  /** Forgets every aircraft that is not in `ids`. */
  keep(ids: ReadonlySet<string>): void {
    for (const id of this.tracks.keys())
      if (!ids.has(id)) this.tracks.delete(id);
  }

  /** Takes a report; returns the event it completes, if any. */
  observe(r: AircraftReport, serverTime: number): GroundEvent | undefined {
    if (serverTime - r.t > MAX_AGE_S) return undefined;
    const track = this.tracks.get(r.icao24);
    const last = track?.change ?? track?.known;
    if (last && r.t <= last.t) return undefined;
    if (!track || !last || r.t - last.t > GAP_S) {
      this.tracks.set(r.icao24, { known: r });
      return undefined;
    }
    const { known, change } = track;
    if (r.onGround === known.onGround) {
      this.tracks.set(r.icao24, { known: r });
      return undefined;
    }
    if (!change && !speedAgrees(known, r)) {
      track.change = r;
      return undefined;
    }
    this.tracks.set(r.icao24, { known: r });
    const first = change ?? r;
    // The report on the ground nearest to the change tells the airport.
    const ground = r.onGround ? first : known;
    return {
      kind: r.onGround ? "landing" : "takeoff",
      icao24: r.icao24,
      callsign: r.callsign ?? known.callsign,
      t: first.t,
      airport: nearestAirport(ground.lat, ground.lon),
    };
  }
}

/** The speeds changed the way the ground flags did. */
function speedAgrees(before: AircraftReport, after: AircraftReport): boolean {
  const [air, ground] = after.onGround ? [before, after] : [after, before];
  return (
    air.speedKt !== undefined &&
    ground.speedKt !== undefined &&
    air.speedKt >= FLY_MIN_KT &&
    ground.speedKt <= TAXI_MAX_KT
  );
}
