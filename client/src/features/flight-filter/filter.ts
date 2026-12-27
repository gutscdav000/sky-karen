// The flight filter (F-23). Pure: no DOM, no requests. It reads only what the
// app already has: the live metadata, the drawn position, and the details of
// aircraft that were opened. Values in one dimension are OR, dimensions AND.
// An aircraft whose data for a dimension is missing matches only `unknown`.
import {
  CATEGORIES,
  airlineDesignator,
  categoryOf,
  registrationOf,
  sentCallsign,
  type Category,
} from "../../domain/category.ts";
import type { AircraftDetails, Flight } from "../../domain/flight.ts";
import { OPERATORS } from "../../domain/operators.ts";
import { airportCodes } from "../flight-search/airports.ts";

/** The choice for aircraft without a value. Lowercase, so never a token. */
export const UNKNOWN = "unknown";

/** Ranges [from, to); a missing end is open. `ground` is not a range. */
export interface Band {
  id: string;
  label: string;
  from?: number;
  to?: number;
}

/** Feet above mean sea level. */
export const ALTITUDE_BANDS: readonly Band[] = [
  { id: "ground", label: "On ground" },
  { id: "0-10000", label: "Below 10,000 ft", to: 10000 },
  { id: "10000-20000", label: "10,000–20,000 ft", from: 10000, to: 20000 },
  { id: "20000-30000", label: "20,000–30,000 ft", from: 20000, to: 30000 },
  { id: "30000-40000", label: "30,000–40,000 ft", from: 30000, to: 40000 },
  { id: "40000-", label: "Above 40,000 ft", from: 40000 },
  { id: UNKNOWN, label: "Unknown" },
];

/** Ground speed in knots. */
export const SPEED_BANDS: readonly Band[] = [
  { id: "0-100", label: "Below 100 kt", to: 100 },
  { id: "100-250", label: "100–250 kt", from: 100, to: 250 },
  { id: "250-400", label: "250–400 kt", from: 250, to: 400 },
  { id: "400-500", label: "400–500 kt", from: 400, to: 500 },
  { id: "500-", label: "Above 500 kt", from: 500 },
  { id: UNKNOWN, label: "Unknown" },
];

/** The dimensions whose values are typed text. */
export const TEXT_DIMENSIONS = [
  "operator",
  "type",
  "registration",
  "callsign",
  "origin",
  "destination",
] as const;
export type TextDimension = (typeof TEXT_DIMENSIONS)[number];

/** The chosen values of each dimension; an empty one filters nothing. */
export interface Filters extends Readonly<
  Record<TextDimension, readonly string[]>
> {
  readonly category: readonly Category[];
  /** Ids of `ALTITUDE_BANDS`. */
  readonly altitude: readonly string[];
  /** Ids of `SPEED_BANDS`. */
  readonly speed: readonly string[];
}
export type Dimension = keyof Filters;

export const NO_FILTERS: Filters = {
  category: [],
  operator: [],
  type: [],
  registration: [],
  callsign: [],
  origin: [],
  destination: [],
  altitude: [],
  speed: [],
};
const DIMENSIONS = Object.keys(NO_FILTERS) as Dimension[];

/** The number of chosen values. */
export const countActive = (filters: Filters): number =>
  DIMENSIONS.reduce((n, d) => n + filters[d].length, 0);

/** True if a filter reads where the aircraft is. */
export const followsMotion = (filters: Filters): boolean =>
  filters.altitude.length + filters.speed.length > 0;

/**
 * True if the result changes as time passes, without new data: aircraft move,
 * and a route from loaded details expires.
 */
export const followsTime = (filters: Filters): boolean =>
  followsMotion(filters) ||
  filters.origin.length + filters.destination.length > 0;

/** The filters with one value added, or removed if it was chosen. */
export function toggled<D extends Dimension>(
  filters: Filters,
  dimension: D,
  value: Filters[D][number],
): Filters {
  const values = filters[dimension] as readonly string[];
  return {
    ...filters,
    [dimension]: values.includes(value)
      ? values.filter((v) => v !== value)
      : [...values, value],
  };
}

/** Uppercase, without accents; only what a value or a link can hold. */
const plain = (text: string) =>
  text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toUpperCase()
    .replace(/[^A-Z0-9 .'&/-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
/** Letters and digits only. Feed callsigns already are: skip the work. */
const compact = (text: string) =>
  /^[A-Z0-9]*$/.test(text) ? text : plain(text).replace(/[^A-Z0-9]/g, "");
const isId = (dimension: TextDimension) =>
  dimension === "registration" || dimension === "callsign";

/** The filter value for typed text, or "" if nothing usable is left. */
export function tokenOf(dimension: TextDimension, text: string): string {
  return (isId(dimension) ? compact : plain)(text).slice(0, 40).trim();
}

export type DetailsOf = (icao24: string) => AircraftDetails | undefined;
const noDetails: DetailsOf = () => undefined;

/** An aircraft's value in a text dimension: a code to match, and a name. */
interface Value {
  code?: string;
  name?: string;
}

function valueOf(
  f: Flight,
  dimension: TextDimension,
  details: AircraftDetails | undefined,
): Value {
  switch (dimension) {
    case "operator": {
      const code = airlineDesignator(f);
      return {
        code,
        name:
          f.meta?.airline ??
          details?.operator ??
          (code && OPERATORS.get(code)?.name),
      };
    }
    case "type":
      return {
        code: f.meta?.model ?? details?.typeCode,
        name: details?.typeName ?? f.meta?.model,
      };
    case "registration":
      return { code: registrationOf(f, details) };
    case "callsign":
      return { code: sentCallsign(f) };
    case "origin":
      return {
        code: f.meta?.from ?? (f.route ?? details?.route)?.from.code,
      };
    case "destination":
      return { code: f.meta?.to ?? (f.route ?? details?.route)?.to.code };
  }
}

type Test = (f: Flight, t: number, details?: AircraftDetails) => boolean;

/** The shortest text that searches in names; shorter text is only a code. */
const MIN_NAME = 3;

function textTest(dimension: TextDimension, values: readonly string[]): Test {
  const unknown = values.includes(UNKNOWN);
  const tokens = values.filter((v) => v !== UNKNOWN);
  const airport = dimension === "origin" || dimension === "destination";
  const codes = new Set(
    airport ? tokens.flatMap((v) => [v, ...airportCodes(v)]) : tokens,
  );
  const names = tokens
    .filter((v) => v.length >= MIN_NAME)
    .map((v) => " " + plain(v));
  // Names repeat across the fleet: match each one once.
  const matched = new Map<string, boolean>();
  const nameMatches = (name: string) => {
    let match = matched.get(name);
    if (match === undefined) {
      const words = " " + plain(name);
      match = names.some((n) => words.includes(n));
      matched.set(name, match);
    }
    return match;
  };
  return (f, _t, details) => {
    const { code, name } = valueOf(f, dimension, details);
    if (code === undefined && name === undefined) return unknown;
    if (code !== undefined) {
      if (isId(dimension)) {
        const id = compact(code);
        return tokens.some((v) => id.startsWith(v));
      }
      if (codes.has(code)) return true;
    }
    return name !== undefined && nameMatches(name);
  };
}

/** A test of one number against the chosen bands. */
function bandTest(bands: readonly Band[], values: readonly string[]) {
  const unknown = values.includes(UNKNOWN);
  const ranges = bands.filter(
    (b) => values.includes(b.id) && (b.from ?? b.to) !== undefined,
  );
  return (value: number | undefined) =>
    value === undefined
      ? unknown
      : ranges.some(
          (b) => value >= (b.from ?? -Infinity) && value < (b.to ?? Infinity),
        );
}

function motionTest(filters: Filters): Test {
  const altitudes =
    filters.altitude.length > 0 && bandTest(ALTITUDE_BANDS, filters.altitude);
  const ground = filters.altitude.includes("ground");
  const speeds =
    filters.speed.length > 0 && bandTest(SPEED_BANDS, filters.speed);
  return (f, t) => {
    // Live aircraft say which values were reported; others know them all.
    const at: { altitude?: number; speed?: number; onGround?: boolean } =
      f.telemetry?.(t) ?? f.position(t);
    if (altitudes && !(at.onGround ? ground : altitudes(at.altitude)))
      return false;
    return !speeds || speeds(at.speed);
  };
}

/**
 * The test for `filters`: does aircraft f pass at time t? Undefined when
 * nothing is filtered. `detailsOf` returns details that are already loaded.
 */
export function compileFilters(
  filters: Filters,
  detailsOf: DetailsOf = noDetails,
): ((f: Flight, t: number) => boolean) | undefined {
  const tests: Test[] = [];
  if (filters.category.length) {
    const categories = new Set(filters.category);
    tests.push((f) => categories.has(categoryOf(f)));
  }
  for (const d of TEXT_DIMENSIONS)
    if (filters[d].length) tests.push(textTest(d, filters[d]));
  // Last: it reads the aircraft's position.
  if (followsMotion(filters)) tests.push(motionTest(filters));
  if (!tests.length) return undefined;
  return (f, t) => {
    const details = detailsOf(f.icao24);
    return tests.every((test) => test(f, t, details));
  };
}

export interface Facet {
  /** The values present, the most frequent first. */
  values: { value: string; label: string; count: number }[];
  /** Aircraft without a value. */
  unknown: number;
}

/** What a text dimension holds in this fleet, to suggest values. */
export function facetOf(
  flights: readonly Flight[],
  dimension: TextDimension,
  detailsOf: DetailsOf = noDetails,
): Facet {
  const found = new Map<string, Facet["values"][number]>();
  let unknown = 0;
  for (const f of flights) {
    const { code, name } = valueOf(f, dimension, detailsOf(f.icao24));
    const value = tokenOf(dimension, code ?? name ?? "");
    if (!value) {
      unknown++;
      continue;
    }
    const entry = found.get(value);
    if (entry) entry.count++;
    else found.set(value, { value, label: name ?? value, count: 1 });
  }
  const values = [...found.values()].sort(
    (a, b) => b.count - a.count || (a.value < b.value ? -1 : 1),
  );
  return { values, unknown };
}

/** The number of aircraft in each category. */
export function categoryCounts(flights: readonly Flight[]) {
  const counts = new Map<Category, number>();
  for (const f of flights) {
    const c = categoryOf(f);
    counts.set(c, (counts.get(c) ?? 0) + 1);
  }
  return counts;
}

/** The link parameter of each dimension. */
const PARAMS: Record<Dimension, string> = {
  category: "cat",
  operator: "op",
  type: "type",
  registration: "reg",
  callsign: "cs",
  origin: "from",
  destination: "to",
  altitude: "alt",
  speed: "gs",
};

/** Adds the filters to a link's parameters. */
export function writeFilters(q: URLSearchParams, filters: Filters): void {
  for (const d of DIMENSIONS)
    if (filters[d].length) q.set(PARAMS[d], filters[d].join(","));
}

const FIXED: Partial<Record<Dimension, readonly { id: string }[]>> = {
  category: CATEGORIES,
  altitude: ALTITUDE_BANDS,
  speed: SPEED_BANDS,
};

/** The filters in a link's parameters, without invalid values; undefined if none. */
export function readFilters(q: URLSearchParams): Filters | undefined {
  const read = (d: Dimension) => {
    const values = (q.get(PARAMS[d]) ?? "")
      .split(",")
      .map((v) =>
        FIXED[d]
          ? FIXED[d].some((x) => x.id === v)
            ? v
            : ""
          : v === UNKNOWN
            ? v
            : tokenOf(d as TextDimension, v),
      )
      .filter(Boolean);
    return [...new Set(values)];
  };
  const filters = Object.fromEntries(
    DIMENSIONS.map((d) => [d, read(d)]),
  ) as unknown as Filters;
  return countActive(filters) ? filters : undefined;
}
