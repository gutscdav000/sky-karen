// Counts the aircraft of a region (F-24) with the taxonomy and the bands of
// the flight filter (F-23), by the rules that the server uses for the globe
// (server/src/stats/). Pure: no DOM, no requests. Each aircraft is read once.
import {
  CATEGORIES,
  airlineDesignator,
  categoryOf,
  sentCallsign,
  type Category,
} from "../../domain/category.ts";
import { emergencyOf } from "../../domain/emergency.ts";
import type { Flight } from "../../domain/flight.ts";
import { OPERATORS } from "../../domain/operators.ts";
import type {
  Bar,
  CodeCount,
  Distribution,
  ListedAircraft,
  Ranked,
  Stats,
} from "../../domain/stats.ts";
import {
  ALTITUDE_BANDS,
  SPEED_BANDS,
  UNKNOWN,
  type Band,
} from "../flight-filter/filter.ts";
import type { CountryAt } from "./countries.ts";

/** Most operators, types and countries listed. */
const TOP = 10;
/** Most military types, and most aircraft in `highest` and `fastest`. */
const SHORT_TOP = 5;
/** Most aircraft listed with an emergency squawk. */
const MAX_EMERGENCIES = 20;

/** What is known about one aircraft now. */
export interface Observation {
  lat: number;
  lon: number;
  /** Feet. */
  altitude?: number;
  /** Knots. */
  speed?: number;
  onGround?: boolean;
  stale?: boolean;
}

/** How often each value occurs. */
class Counter {
  private readonly counts = new Map<string, number>();
  private known = 0;
  private unknown = 0;

  add(value: string | undefined) {
    if (!value) {
      this.unknown++;
      return;
    }
    this.known++;
    this.counts.set(value, (this.counts.get(value) ?? 0) + 1);
  }

  /** The most frequent values; equal counts in alphabetical order. */
  ranked<T>(size: number, entry: (value: string, count: number) => T) {
    const top = [...this.counts]
      .sort(([a, n], [b, m]) => m - n || (a < b ? -1 : 1))
      .slice(0, size)
      .map(([value, count]) => entry(value, count));
    return { known: this.known, unknown: this.unknown, top } as Ranked<T>;
  }
}

/** The aircraft in each band; the bands are in ascending order. */
class Histogram {
  private readonly counts = new Map<string, number>();
  private readonly ranges: readonly Band[];
  private unknown = 0;

  constructor(private readonly bands: readonly Band[]) {
    this.ranges = bands.filter((b) => (b.from ?? b.to) !== undefined);
  }

  add(value: number | undefined) {
    const band =
      value === undefined
        ? undefined
        : this.ranges.find((b) => value < (b.to ?? Infinity));
    if (band) this.count(band.id);
    else this.unknown++;
  }

  count(id: string) {
    this.counts.set(id, (this.counts.get(id) ?? 0) + 1);
  }

  finish(): Distribution {
    const bands: Bar[] = this.bands
      .filter((b) => b.id !== UNKNOWN)
      .map(({ id }) => ({ id, count: this.counts.get(id) ?? 0 }));
    const known = bands.reduce((n, b) => n + b.count, 0);
    return { known, unknown: this.unknown, bands };
  }
}

/** The aircraft with the largest values, kept short while counting. */
class Largest {
  private readonly best: { value: number; flight: Flight; at: Observation }[] =
    [];

  add(value: number | undefined, flight: Flight, at: Observation) {
    if (value === undefined) return;
    const { best } = this;
    if (best.length === SHORT_TOP && value <= best[SHORT_TOP - 1].value) return;
    const i = best.findIndex((b) => value > b.value);
    best.splice(i < 0 ? best.length : i, 0, { value, flight, at });
    best.length = Math.min(best.length, SHORT_TOP);
  }

  finish(): ListedAircraft[] {
    return this.best.map(({ flight, at }) => listed(flight, at));
  }
}

function listed(flight: Flight, at: Observation): ListedAircraft {
  const { lat, lon, altitude, speed } = at;
  return {
    icao24: flight.icao24,
    callsign: sentCallsign(flight),
    type: flight.meta?.model,
    lat,
    lon,
    altitude,
    speed,
    squawk: flight.squawk,
  };
}

const codeCount = (code: string, count: number): CodeCount => ({ code, count });

function operatorCount(code: string, count: number): CodeCount {
  const name = OPERATORS.get(code)?.name;
  return name ? { code, name, count } : { code, count };
}

export class StatsTally {
  private airborne = 0;
  private onGround = 0;
  private groundUnknown = 0;
  private stale = 0;
  private readonly categories = new Map<Category, number>();
  private readonly operators = new Counter();
  private readonly types = new Counter();
  private readonly military = new Counter();
  private readonly countries = new Counter();
  private readonly altitude = new Histogram(ALTITUDE_BANDS);
  private readonly speed = new Histogram(SPEED_BANDS);
  private readonly highest = new Largest();
  private readonly fastest = new Largest();
  private squawks = 0;
  private readonly emergencies: ListedAircraft[] = [];

  constructor(private readonly countryAt?: CountryAt) {}

  add(f: Flight, at: Observation) {
    if (at.stale) {
      this.stale++;
      return;
    }
    const category = categoryOf(f);
    this.categories.set(category, (this.categories.get(category) ?? 0) + 1);
    const type = f.meta?.model;
    this.types.add(type);
    if (category === "military") this.military.add(type);
    if (this.countryAt) this.countries.add(this.countryAt(at.lat, at.lon));
    this.speed.add(at.speed);
    if (f.squawk) this.squawks++;
    if (emergencyOf(f.squawk)) this.emergencies.push(listed(f, at));
    if (at.onGround) {
      this.onGround++;
      this.altitude.count("ground");
      return;
    }
    this.altitude.add(at.altitude);
    if (at.onGround === undefined) {
      this.groundUnknown++;
      return;
    }
    this.airborne++;
    // The simulation names the airline; the feed only has the callsign.
    this.operators.add(airlineDesignator(f) ?? f.meta?.airline);
    this.highest.add(at.altitude, f, at);
    this.fastest.add(at.speed, f, at);
  }

  finish(): Stats {
    const { airborne, onGround, groundUnknown, stale, squawks } = this;
    const total = airborne + onGround + groundUnknown;
    return {
      aircraft: {
        total,
        airborne,
        onGround,
        groundUnknown,
        stale,
      },
      categories: CATEGORIES.map(({ id }) => ({
        id,
        count: this.categories.get(id) ?? 0,
      })),
      operators: this.operators.ranked(TOP, operatorCount),
      types: {
        ...this.types.ranked(TOP, codeCount),
        military: this.military.ranked(SHORT_TOP, codeCount).top,
      },
      altitude: this.altitude.finish(),
      speed: this.speed.finish(),
      ...(this.countryAt && {
        countries: this.countries.ranked(TOP, (name, count) => ({
          name,
          count,
        })),
      }),
      highest: this.highest.finish(),
      fastest: this.fastest.finish(),
      ...(squawks && {
        emergencies: {
          known: squawks,
          unknown: total - squawks,
          count: this.emergencies.length,
          aircraft: this.emergencies
            .sort((a, b) => (a.icao24 < b.icao24 ? -1 : 1))
            .slice(0, MAX_EMERGENCIES),
        },
      }),
    };
  }
}
