import { describe, expect, test } from "vitest";
import type { AircraftDetails, Flight } from "../src/data.ts";
import { flights as simulated } from "../src/data/simulation/flights.ts";
import {
  SEARCH_LIMIT,
  buildIndex,
  findFlights,
} from "../src/features/flight-search/match.ts";

function live(
  icao24: string,
  callsign: string,
  from?: string,
  to?: string,
): Flight {
  return {
    icao24,
    callsign,
    meta: { model: "A320", from, to },
    route: null,
    position: () => ({ lon: 0, lat: 0, altitude: 0, heading: 0 }),
    telemetry: () => ({}),
  };
}

const dlh = live("3c6444", "DLH4AB", "EDDF", "LEMD");
const ryr = live("4ca1b2", "RYR12KP", "EIDW", "EDDF");
const anon = live("a1b2c3", "A1B2C3");
const flights = [dlh, ryr, anon];
const ids = (fs: readonly Flight[]) => fs.map((f) => f.icao24);

describe("flight search for live flights", () => {
  test("finds by callsign and by ICAO 24-bit address, ignoring case", () => {
    const index = buildIndex(flights);
    expect(ids(findFlights(index, "dlh4"))).toEqual(["3c6444"]);
    expect(ids(findFlights(index, " 4CA1B2 "))).toEqual(["4ca1b2"]);
  });

  test("finds by departure or arrival airport code from the feed", () => {
    const index = buildIndex(flights);
    expect(ids(findFlights(index, "EDDF"))).toEqual(["3c6444", "4ca1b2"]);
    expect(ids(findFlights(index, "lemd"))).toEqual(["3c6444"]);
  });

  test("finds by registration only once the details are loaded", () => {
    const details: AircraftDetails = {
      registration: "D-AIUA",
      route: null,
      sources: [],
    };
    expect(findFlights(buildIndex(flights), "D-AIUA")).toEqual([]);
    const index = buildIndex(flights, (id) =>
      id === "3c6444" ? details : undefined,
    );
    expect(ids(findFlights(index, "d-aiua"))).toEqual(["3c6444"]);
    expect(ids(findFlights(index, "DAIUA"))).toEqual(["3c6444"]);
  });

  test("ranks exact matches before prefixes before substrings", () => {
    const a = live("aaaaa1", "XDLH1");
    const b = live("aaaaa2", "DLH12");
    const c = live("aaaaa3", "DLH1");
    expect(ids(findFlights(buildIndex([a, b, c]), "DLH1"))).toEqual([
      "aaaaa3",
      "aaaaa2",
      "aaaaa1",
    ]);
  });

  test("caps the results for a large feed", () => {
    const many = Array.from({ length: 9000 }, (_, i) =>
      live((0x100000 + i).toString(16), `TST${i}`, "EDDF", "KJFK"),
    );
    const index = buildIndex(many);
    expect(findFlights(index, "")).toHaveLength(SEARCH_LIMIT);
    expect(findFlights(index, "EDDF")).toHaveLength(SEARCH_LIMIT);
    expect(ids(findFlights(index, "TST8999"))).toEqual([many[8999].icao24]);
  });
});

describe("flight search for the simulator", () => {
  test("lists every simulated flight for an empty query", () => {
    expect(SEARCH_LIMIT).toBeGreaterThanOrEqual(simulated.length);
    expect(findFlights(buildIndex(simulated), "")).toEqual(simulated);
  });

  test("matches the same fields as before: callsign, airports, cities, airline", () => {
    const index = buildIndex(simulated);
    for (const q of ["BA178", "lhr", "London", "British"]) {
      const before = simulated.filter((f) =>
        [
          f.callsign,
          f.route?.from.code,
          f.route?.to.code,
          f.route?.from.city,
          f.route?.to.city,
          f.meta?.airline,
        ].some((s) => s?.toLowerCase().includes(q.toLowerCase())),
      );
      expect(new Set(findFlights(index, q))).toEqual(new Set(before));
    }
    // Simulated addresses are not searchable, as before.
    expect(findFlights(index, "f00000")).toEqual([]);
  });
});
