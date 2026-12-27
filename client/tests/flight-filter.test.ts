// The flight filter (F-23): OR within a dimension, AND across dimensions.
import { describe, expect, test } from "vitest";
import type {
  AircraftDetails,
  Flight,
  Position,
} from "../src/domain/flight.ts";
import {
  NO_FILTERS,
  UNKNOWN,
  compileFilters,
  countActive,
  facetOf,
  toggled,
  tokenOf,
  type Filters,
} from "../src/features/flight-filter/filter.ts";
import { readView, writeView } from "../src/features/share/link.ts";

function live(
  icao24: string,
  callsign: string | null,
  meta: Flight["meta"],
  at: Partial<Position> & { ground?: boolean } = {},
): Flight {
  const position = { lon: 0, lat: 0, altitude: 0, heading: 0, ...at };
  return {
    icao24,
    callsign: callsign ?? icao24.toUpperCase(),
    meta,
    route: null,
    position: () => position,
    telemetry: () => ({
      altitude: at.altitude,
      speed: at.speed,
      onGround: at.ground ?? false,
    }),
  };
}

const dlh = live(
  "3c6444",
  "DLH4AB",
  { model: "A320", from: "EDDF", to: "LEMD" },
  { altitude: 35000, speed: 450 },
);
const ryr = live(
  "4ca1b2",
  "RYR12KP",
  { model: "B738", from: "EIDW", to: "EDDF" },
  { altitude: 9000, speed: 300 },
);
const fdx = live(
  "a1b2c4",
  "FDX77",
  { model: "B77L", from: "KMEM", to: "EDDF" },
  { altitude: 38000, speed: 510 },
);
const cub = live(
  "a00001",
  "N1",
  { model: "J3" },
  { altitude: 1500, speed: 70 },
);
const taxi = live(
  "4b0001",
  "SWR9",
  { model: "BCS3" },
  { speed: 12, ground: true },
);
const bare = live("0d0001", null, undefined);
const all = [dlh, ryr, fdx, cub, taxi, bare];

function passing(
  patch: Partial<Filters>,
  details?: (id: string) => AircraftDetails | undefined,
) {
  const test = compileFilters({ ...NO_FILTERS, ...patch }, details);
  return test ? all.filter((f) => test(f, 0)) : all;
}

describe("compileFilters", () => {
  test("no filter compiles to nothing, so every aircraft passes", () => {
    expect(compileFilters(NO_FILTERS)).toBeUndefined();
  });

  test("values in one dimension are OR", () => {
    expect(passing({ category: ["cargo"] })).toEqual([fdx]);
    expect(passing({ category: ["cargo", "general"] })).toEqual([fdx, cub]);
    expect(passing({ operator: ["DLH", "RYR"] })).toEqual([dlh, ryr]);
  });

  test("dimensions are AND", () => {
    expect(
      passing({ category: ["passenger", "cargo"], destination: ["EDDF"] }),
    ).toEqual([ryr, fdx]);
    expect(
      passing({
        category: ["passenger", "cargo"],
        destination: ["EDDF"],
        altitude: ["0-10000"],
      }),
    ).toEqual([ryr]);
    expect(passing({ category: ["cargo"], operator: ["DLH"] })).toEqual([]);
  });

  test("operators match by designator or by the start of a word in the name", () => {
    expect(passing({ operator: ["LUFTHANSA"] })).toEqual([dlh]);
    expect(passing({ operator: ["EXPRESS"] })).toEqual([fdx]);
    // Too short for a name, and no designator.
    expect(passing({ operator: ["LU"] })).toEqual([]);
  });

  test("airports match by IATA or ICAO code", () => {
    expect(passing({ origin: ["FRA"] })).toEqual([dlh]);
    expect(passing({ origin: ["EDDF"] })).toEqual([dlh]);
    expect(passing({ destination: ["FRA", "MAD"] })).toEqual([dlh, ryr, fdx]);
  });

  test("types, callsigns and registrations", () => {
    expect(passing({ type: ["A320", "J3"] })).toEqual([dlh, cub]);
    expect(passing({ callsign: ["RYR", "N1"] })).toEqual([ryr, cub]);
    expect(passing({ registration: ["N1"] })).toEqual([cub]);
    expect(passing({ registration: ["DAIUA"] })).toEqual([]);
    const details = (id: string) =>
      id === dlh.icao24
        ? { registration: "D-AIUA", route: null, sources: [] }
        : undefined;
    expect(passing({ registration: ["DAIUA"] }, details)).toEqual([dlh]);
  });

  test("altitude and speed bands include their lower end only", () => {
    const at = (altitude: number, speed: number) =>
      live("4ca1b2", "RYR1", undefined, { altitude, speed });
    const low = compileFilters({ ...NO_FILTERS, altitude: ["0-10000"] })!;
    expect(low(at(-50, 0), 0)).toBe(true);
    expect(low(at(9999, 0), 0)).toBe(true);
    expect(low(at(10000, 0), 0)).toBe(false);
    const fast = compileFilters({ ...NO_FILTERS, speed: ["500-"] })!;
    expect(fast(at(0, 499.9), 0)).toBe(false);
    expect(fast(at(0, 500), 0)).toBe(true);
    // On the ground is its own band, with or without an altitude.
    expect(passing({ altitude: ["ground"] })).toEqual([taxi]);
    expect(passing({ altitude: ["0-10000"] })).toEqual([ryr, cub]);
  });

  test("missing data never matches a value, and has its own choice", () => {
    expect(passing({ category: ["unknown"] })).toEqual([bare]);
    expect(passing({ type: [UNKNOWN] })).toEqual([bare]);
    expect(passing({ type: ["A320", UNKNOWN] })).toEqual([dlh, bare]);
    expect(passing({ origin: [UNKNOWN] })).toEqual([cub, taxi, bare]);
    expect(passing({ operator: [UNKNOWN] })).toEqual([cub, bare]);
    expect(passing({ altitude: [UNKNOWN] })).toEqual([bare]);
    expect(passing({ speed: [UNKNOWN] })).toEqual([bare]);
    // The address stands in for a missing callsign, but is none.
    expect(passing({ callsign: ["0D0001"] })).toEqual([]);
    expect(passing({ callsign: [UNKNOWN] })).toEqual([bare]);
    expect(passing({ registration: [UNKNOWN] })).toEqual([
      dlh,
      ryr,
      taxi,
      bare,
    ]);
  });
});

describe("filter values", () => {
  test("typed text becomes a token", () => {
    expect(tokenOf("operator", "  aer  lingus, ")).toBe("AER LINGUS");
    expect(tokenOf("operator", "Aeroméxico")).toBe("AEROMEXICO");
    expect(tokenOf("registration", "d-aiua")).toBe("DAIUA");
    expect(tokenOf("type", " ,;")).toBe("");
    // Typed text is never the "unknown" choice.
    expect(tokenOf("callsign", UNKNOWN)).not.toBe(UNKNOWN);
  });

  test("toggled adds and removes one value and keeps the input as it is", () => {
    const one = toggled(NO_FILTERS, "category", "cargo");
    const two = toggled(one, "category", "passenger");
    expect(two.category).toEqual(["cargo", "passenger"]);
    expect(toggled(two, "category", "cargo").category).toEqual(["passenger"]);
    expect(NO_FILTERS.category).toEqual([]);
    expect(countActive(toggled(two, "operator", "DLH"))).toBe(3);
  });

  test("facets count the values present and the aircraft without one", () => {
    expect(facetOf(all, "destination")).toEqual({
      values: [
        { value: "EDDF", label: "EDDF", count: 2 },
        { value: "LEMD", label: "LEMD", count: 1 },
      ],
      unknown: 3,
    });
    expect(facetOf(all, "operator").values).toContainEqual({
      value: "DLH",
      label: "Lufthansa",
      count: 1,
    });
  });
});

describe("filters in the link", () => {
  test("every dimension survives a round trip", () => {
    const filters: Filters = {
      category: ["cargo", "lighter-than-air", "unknown"],
      operator: ["DLH", "AER LINGUS", "AT&T", UNKNOWN],
      type: ["A388"],
      registration: ["DAIUA"],
      callsign: ["RYR"],
      origin: ["FRA", UNKNOWN],
      destination: ["KJFK"],
      altitude: ["ground", "0-10000", "40000-"],
      speed: ["500-", UNKNOWN],
    };
    const hash = writeView({ sel: "3c6444", filters });
    expect(readView(hash)).toEqual({ sel: "3c6444", filters });
    expect(writeView(readView(hash))).toBe(hash);
    // Through a real URL, as the address bar holds it.
    const url = new URL("https://example.test/?source=live");
    url.hash = hash;
    expect(readView(new URL(url.href).hash)).toEqual({
      sel: "3c6444",
      filters,
    });
  });

  test("a link keeps every value of a long list", () => {
    const callsign = Array.from({ length: 300 }, (_, i) => `DLH${i}`);
    const filters: Filters = { ...NO_FILTERS, callsign };
    expect(readView(writeView({ filters })).filters).toEqual(filters);
  });

  test("a link without filters stays as it was", () => {
    expect(writeView({ filters: NO_FILTERS })).toBe("");
    expect(readView("#sel=3c6444")).toEqual({ sel: "3c6444" });
  });

  test("junk is left out", () => {
    expect(readView("#cat=spaceship&alt=high&gs=&op=,,%20,")).toEqual({});
    expect(readView("#cat=cargo,spaceship,cargo&op=dlh").filters).toEqual({
      ...NO_FILTERS,
      category: ["cargo"],
      operator: ["DLH"],
    });
  });
});
