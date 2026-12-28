// F-21: takeoffs and landings from successive reports of the ground flag.
import { describe, expect, test } from "vitest";
import type { AircraftReport } from "../src/domain/source.ts";
import {
  GAP_S,
  GroundDetector,
  type GroundEvent,
} from "../src/features/follow/detector.ts";
import {
  airportByCode,
  nearestAirport,
} from "../src/features/flight-search/airports.ts";

const [FRA_LON, FRA_LAT] = airportByCode("FRA")!.point;
const T0 = 1_800_000_000;

const report = (
  t: number,
  onGround: boolean,
  over: Partial<AircraftReport> = {},
): AircraftReport => ({
  icao24: "3c6444",
  callsign: "DLH4AB",
  t: T0 + t,
  lat: FRA_LAT,
  lon: FRA_LON,
  onGround,
  speedKt: onGround ? 12 : 150,
  ...over,
});

/** Feeds the reports, each as new as the server's clock; returns the events. */
function events(reports: AircraftReport[], d = new GroundDetector()) {
  return reports
    .map((r) => d.observe(r, r.t + 5))
    .filter((e): e is GroundEvent => !!e);
}

describe("transitions", () => {
  test("a landing raises one event with its airport and time", () => {
    const found = events([
      report(0, false),
      report(30, false),
      report(60, true),
      report(90, true),
      report(120, true),
    ]);
    expect(found).toEqual([
      {
        kind: "landing",
        icao24: "3c6444",
        callsign: "DLH4AB",
        t: T0 + 60,
        airport: airportByCode("FRA"),
      },
    ]);
  });

  test("a takeoff names the airport of the last report on the ground", () => {
    const found = events([
      report(0, true),
      report(30, false, { lat: FRA_LAT + 0.2 }),
      report(60, false, { lat: FRA_LAT + 0.4 }),
    ]);
    expect(found).toMatchObject([
      { kind: "takeoff", t: T0 + 30, airport: { code: "FRA" } },
    ]);
  });

  test("a landing and the next takeoff are two events", () => {
    expect(
      events([
        report(0, false),
        report(60, true),
        report(1200 - 600, true),
        report(1200, true),
        report(1230, false),
      ]).map((e) => e.kind),
    ).toEqual(["landing", "takeoff"]);
  });

  test("works at the five-minute pace of an aircraft out of view", () => {
    expect(
      events([report(0, false), report(300, false), report(600, true)]).map(
        (e) => e.kind,
      ),
    ).toEqual(["landing"]);
  });
});

describe("noise", () => {
  test("one odd flag raises nothing", () => {
    expect(
      events([
        report(0, false),
        report(10, true, { speedKt: 150 }),
        report(20, false),
        report(30, false),
      ]),
    ).toEqual([]);
    expect(
      events([
        report(0, true),
        report(10, false, { speedKt: 0 }),
        report(20, true),
      ]),
    ).toEqual([]);
  });

  test("without a clear change of speed, a second report confirms", () => {
    const d = new GroundDetector();
    const runway = { speedKt: 120 };
    expect(events([report(0, false), report(10, true, runway)], d)).toEqual([]);
    expect(events([report(20, true, runway)], d)).toMatchObject([
      { kind: "landing", t: T0 + 10 },
    ]);
    expect(events([report(30, true)], d)).toEqual([]);
  });

  test("a flag that flips on every report raises nothing", () => {
    expect(
      events(
        Array.from({ length: 20 }, (_, i) =>
          report(i * 10, i % 2 === 1, { speedKt: 45 }),
        ),
      ),
    ).toEqual([]);
  });
});

describe("the baseline", () => {
  test("the first report never raises an event", () => {
    expect(events([report(0, true)])).toEqual([]);
    expect(events([report(0, false)])).toEqual([]);
  });

  test("the same or an older report counts once", () => {
    const d = new GroundDetector();
    expect(
      events(
        [
          report(0, false),
          report(30, true, { speedKt: 120 }),
          report(30, true, { speedKt: 120 }),
          report(10, false),
          report(30, true, { speedKt: 120 }),
        ],
        d,
      ),
    ).toEqual([]);
  });

  test("reports older than three minutes are not used", () => {
    const d = new GroundDetector();
    d.observe(report(0, false), T0 + 5);
    expect(d.observe(report(60, true), T0 + 60 + 181)).toBeUndefined();
    // It did not move the baseline either: the next current one does.
    expect(d.observe(report(300, true), T0 + 305)?.kind).toBe("landing");
  });

  test("a gap starts again, so a reappearance is no event", () => {
    expect(
      events([
        report(0, false),
        report(GAP_S + 1, true),
        report(GAP_S + 31, true),
      ]),
    ).toEqual([]);
  });

  test("a server restart starts again without a false event", () => {
    const d = new GroundDetector();
    d.epoch("live", 800);
    events([report(0, false)], d);
    d.epoch("live", 801);
    d.epoch("followed", 700); // another feed: its own count
    d.epoch("live", 3);
    expect(events([report(30, true), report(60, true)], d)).toEqual([]);
  });

  test("a forgotten aircraft starts again", () => {
    const d = new GroundDetector();
    events([report(0, false)], d);
    d.keep(new Set());
    expect(events([report(30, true)], d)).toEqual([]);
  });
});

describe("the nearest airport", () => {
  test("needs a report close to one airport", () => {
    expect(nearestAirport(FRA_LAT, FRA_LON)?.code).toBe("FRA");
    expect(nearestAirport(FRA_LAT + 0.01, FRA_LON + 0.02)?.code).toBe("FRA");
    expect(nearestAirport(45, -30)).toBeUndefined(); // the Atlantic
    expect(nearestAirport(FRA_LAT + 0.09, FRA_LON)).toBeUndefined(); // 10 km
  });

  test("is unknown for a landing far from every airport", () => {
    const field = { lat: 45, lon: -30 };
    const found = events([report(0, false, field), report(30, true, field)]);
    expect(found).toHaveLength(1);
    expect(found[0].airport).toBeUndefined();
  });
});
