// F-18: the airport board's lists: which aircraft are inbound, which
// departures were observed, the estimated arrival time and the order.
import { expect, test } from "vitest";
import {
  DepartureLog,
  airportBoard,
  etaSeconds,
  type BoardInput,
} from "../src/features/airport-board/board.ts";
import type {
  AircraftDetails,
  Airport,
  Flight,
  Telemetry,
} from "../src/domain/flight.ts";

const FRA: Airport = {
  code: "FRA",
  city: "Frankfurt",
  point: [8.5706, 50.0333],
};
const LHR: Airport = {
  code: "LHR",
  city: "London",
  point: [-0.4619, 51.4706],
};
const NOW = 1_797_432_600;
/** Kilometres in one degree of latitude on the app's sphere. */
const KM_PER_DEG = 111.195;

interface Plane {
  id: string;
  cs?: string;
  from?: string;
  to?: string;
  type?: string;
  /** Kilometres north of Frankfurt. */
  km?: number;
  t?: Telemetry;
}
/** Southbound to Frankfurt at 450 kt and cruise level, unless `t` says otherwise. */
const plane = (p: Plane): Flight & { report: Telemetry } => ({
  icao24: p.id,
  callsign: p.cs ?? "DLH1",
  meta: { from: p.from, to: p.to, model: p.type },
  position: () => ({
    lat: FRA.point[1] + (p.km ?? 500) / KM_PER_DEG,
    lon: FRA.point[0],
    altitude: p.t?.altitude ?? 35_000,
    heading: p.t?.track ?? 180,
  }),
  report: {
    altitude: 35_000,
    onGround: false,
    speed: 450,
    track: 180,
    verticalRate: 0,
    ...p.t,
  },
});
const input = (
  planes: Plane[],
  more: Partial<BoardInput> = {},
): BoardInput => ({
  airport: FRA,
  flights: planes.map(plane),
  position: (f) => f.position(NOW),
  telemetry: (f) => (f as ReturnType<typeof plane>).report,
  atS: NOW,
  ...more,
});
const inbound = (planes: Plane[], more?: Partial<BoardInput>) =>
  airportBoard(input(planes, more), []).inbound;

test("inbound are the airborne aircraft whose route ends here, soonest first", () => {
  const rows = inbound([
    { id: "000001", from: "KJFK", to: "EDDF", km: 3000 },
    { id: "000002", from: "EGLL", to: "EDDF", km: 200, type: "A320" },
    { id: "000003", from: "EDDF", to: "EGLL", km: 100 }, // outbound
    { id: "000004", from: "EGLL", to: "LEMD", km: 50 }, // passing by
    { id: "000005", km: 20 }, // no route
    { id: "000006", from: "EGLL", to: "EDDF", km: 0, t: { onGround: true } },
    { id: "000007", from: "EGLL", to: "EDDF", km: 900 },
  ]);
  expect(rows.map((r) => r.icao24)).toEqual(["000002", "000007", "000001"]);
  expect(rows[0]).toMatchObject({
    callsign: "DLH1",
    operator: "Lufthansa",
    type: "A320",
    other: { code: "LHR", city: "London" },
    stale: false,
  });
  expect(rows[0].eta!.basis).toBe("estimated");
  expect(rows[0].eta!.atS).toBeGreaterThan(NOW);
});

test("the order is by arrival time, not by distance", () => {
  const to = { from: "EGLL", to: "EDDF" };
  const rows = inbound([
    { id: "000001", ...to, km: 100, t: { speed: 100 } },
    { id: "000002", ...to, km: 150, t: { speed: 450 } },
  ]);
  expect(rows.map((r) => r.icao24)).toEqual(["000002", "000001"]);
  expect(rows[0].distanceM).toBeGreaterThan(rows[1].distanceM);
});

test("a flight number that goes out and back is inbound only on its way back", () => {
  const loop = { from: "EDDF", to: "EDDF" };
  const board = airportBoard(
    input([
      { id: "000001", ...loop, km: 400 }, // toward Frankfurt
      { id: "000002", ...loop, km: 400, t: { track: 0 } },
      { id: "000003", ...loop, km: 60, t: { track: 0, altitude: 24_000 } },
      // On the downwind leg of the approach.
      { id: "000004", ...loop, km: 20, t: { track: 0, altitude: 5000 } },
      { id: "000005", ...loop, km: 20, t: climbing },
    ]),
    [],
  );
  expect(board.inbound.map((r) => r.icao24)).toEqual(["000004", "000001"]);
  // The airport between is not in the feed.
  expect(board.inbound[0].other).toBeUndefined();
  expect(board.coverage.unobservedDepartures).toBe(3);
});

test("the arrival is estimated from distance and speed, never earlier than the direct flight", () => {
  const direct = (km: number, mps: number) => (km * 1000) / mps;
  for (const km of [5, 40, 150, 400, 1500, 6000]) {
    const eta = etaSeconds(km * 1000, 230);
    expect(eta).toBeGreaterThan(direct(km, 230));
    expect(eta).toBeLessThan(direct(km, 230) + 25 * 60);
  }
  // Farther is later, and faster is sooner.
  for (let km = 1; km < 1000; km++)
    expect(etaSeconds((km + 1) * 1000, 230)).toBeGreaterThan(
      etaSeconds(km * 1000, 230),
    );
  expect(etaSeconds(1e6, 250)).toBeLessThan(etaSeconds(1e6, 200));
});

test("without a usable speed, or with stale data, the ETA is unknown and comes last", () => {
  const to = { from: "EGLL", to: "EDDF" };
  const rows = inbound([
    { id: "000001", ...to, km: 100, t: { speed: undefined } },
    { id: "000002", ...to, km: 90, t: { stale: true } },
    { id: "000003", ...to, km: 80, t: { motion: "stale" } },
    { id: "000004", ...to, km: 70, t: { speed: 10 } },
    { id: "000005", ...to, km: 4000 }, // still south of the pole
    // Far away and flying away from the airport: not a direct flight there.
    { id: "000006", ...to, km: 1000, t: { track: 0 } },
    // Near it, that is a downwind leg.
    { id: "000007", ...to, km: 20, t: { track: 0, speed: 200 } },
  ]);
  expect(rows.map((r) => [r.icao24, !!r.eta])).toEqual([
    ["000007", true],
    ["000005", true],
    // Then by distance.
    ["000004", false],
    ["000003", false],
    ["000002", false],
    ["000001", false],
    ["000006", false],
  ]);
  expect(rows.filter((r) => r.stale).map((r) => r.icao24)).toEqual([
    "000003",
    "000002",
  ]);
  // Held positions after a pause are all old.
  const held = inbound([{ id: "000005", ...to }], { held: true });
  expect(held[0]).toMatchObject({ stale: true, eta: undefined });
});

test("the order does not depend on the input order", () => {
  const same = ["00000c", "00000a", "00000b"].map((id) => ({
    id,
    from: "EGLL",
    to: "EDDF",
  }));
  const ids = (p: Plane[]) => inbound(p).map((r) => r.icao24);
  expect(ids(same)).toEqual(["00000a", "00000b", "00000c"]);
  expect(ids([...same].reverse())).toEqual(ids(same));
});

test("details that are already loaded complete a row; a full feed route wins", () => {
  const details: AircraftDetails = {
    typeName: "Airbus A320-214",
    operator: "Lufthansa CityLine",
    route: { from: LHR, to: FRA },
    sources: [],
  };
  const rows = inbound(
    [
      { id: "000001" },
      { id: "000002", from: "EGLL", to: "LEMD" },
      { id: "000003" },
    ],
    { details: (id) => (id === "000003" ? undefined : details) },
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    icao24: "000001",
    operator: "Lufthansa CityLine",
    type: "Airbus A320-214",
    other: { code: "LHR" },
  });
});

const climbing: Telemetry = {
  altitude: 4000,
  speed: 220,
  track: 0,
  verticalRate: 2000,
};
/** What the log holds for Frankfurt after observing these states in turn. */
function departures(...states: Plane[][]) {
  const log = new DepartureLog();
  let last = input([]);
  states.forEach((planes, i) => {
    last = input(planes, { atS: NOW + i * 5 });
    log.observe(last);
  });
  return airportBoard(last, log.at(FRA));
}

test("a route from here alone is not a departure", () => {
  const board = departures([
    { id: "000001", from: "EDDF", to: "EGLL", km: 400 },
  ]);
  expect(board.departures).toEqual([]);
  expect(board.coverage.unobservedDepartures).toBe(1);
});

test("an aircraft climbing out near the airport on a route from here is an observed departure", () => {
  const route = { from: "EDDF", to: "EGLL" };
  const board = departures([
    { id: "000001", ...route, km: 12, t: climbing },
    { id: "000002", km: 12, t: climbing }, // its airport is not known
    { id: "000003", from: "EGLL", to: "EDDF", km: 12, t: climbing }, // a go-around
    { id: "000004", ...route, km: 12, t: { ...climbing, verticalRate: 0 } },
    { id: "000005", ...route, km: 12, t: { ...climbing, track: 180 } }, // toward it
    { id: "000006", ...route, km: 200, t: climbing },
    { id: "000007", ...route, km: 12, t: { ...climbing, altitude: undefined } },
    { id: "000008", ...route, km: 12, t: { ...climbing, stale: true } },
  ]);
  expect(board.departures).toHaveLength(1);
  expect(board.departures[0]).toMatchObject({
    icao24: "000001",
    other: { code: "LHR" },
    seen: { basis: "climb-out", atS: NOW },
  });
  expect(board.coverage.unobservedDepartures).toBe(5);
});

test("an aircraft seen on the ground here and then in the air departed, route or not", () => {
  const board = departures(
    [{ id: "000001", km: 1, t: { onGround: true, speed: 10 } }],
    [{ id: "000001", km: 5, t: climbing }],
    [{ id: "000001", km: 60 }],
  );
  expect(board.departures).toMatchObject([
    { icao24: "000001", seen: { basis: "ground-to-air", atS: NOW + 5 } },
  ]);
  expect(board.departures[0].other).toBeUndefined();
  // On the ground at another airport, or airborne far from here since: no.
  expect(
    departures(
      [{ id: "000001", km: 50, t: { onGround: true } }],
      [{ id: "000001", km: 55, t: climbing }],
    ).departures,
  ).toEqual([]);
  expect(
    departures(
      [{ id: "000001", km: 1, t: { onGround: true } }],
      [{ id: "000001", km: 4000 }],
    ).departures,
  ).toEqual([]);
});

test("departures stay listed while tracked, the latest first; another callsign or a landing ends them", () => {
  const route = { from: "EDDF", to: "EGLL" };
  const first = { id: "000001", ...route, km: 12, t: climbing };
  const second = { id: "000002", ...route, km: 10, t: climbing };
  const away = { ...first, km: 300, t: {} };
  const ids = (...s: Plane[][]) =>
    departures(...s).departures.map((r) => r.icao24);
  expect(ids([first], [away, second])).toEqual(["000002", "000001"]);
  expect(ids([first], [second])).toEqual(["000002"]); // left the feed
  expect(ids([first], [{ ...away, cs: "DLH2" }])).toEqual([]);
  expect(ids([first], [{ ...away, t: { onGround: true } }])).toEqual([]);
});

/** Out of Frankfurt and back under one callsign. */
const loop = { id: "000001", from: "EDDF", to: "EDDF" };
const out = { ...loop, km: 12, t: climbing };

test("an aircraft on its way back stays inbound until it lands", () => {
  // Its landing elsewhere was not seen.
  const states: Plane[][] = [
    [out],
    [{ ...loop, km: 300 }],
    [{ ...loop, km: 100 }],
    [{ ...loop, km: 40, t: { altitude: 9000, verticalRate: -1500 } }],
    // On the downwind leg of the approach.
    [{ ...loop, km: 20, t: { track: 0, altitude: 5000 } }],
  ];
  for (let n = 2; n <= states.length; n++) {
    const board = departures(...states.slice(0, n));
    expect(board.departures).toEqual([]);
    expect(board.inbound).toHaveLength(1);
  }
});

test("a way back that nobody watched ends the departure when the aircraft descends", () => {
  const log = new DepartureLog();
  log.observe(input([out]));
  log.observe(input([{ ...loop, km: 300 }], { airport: LHR }));
  const near = input([{ ...loop, km: 100, t: { verticalRate: -1500 } }]);
  log.observe(near);
  const board = airportBoard(near, log.at(FRA));
  expect(board.departures).toEqual([]);
  expect(board.inbound).toHaveLength(1);
});

test("a departure that turns back over the airport while it climbs is still a departure", () => {
  const board = departures(
    [out],
    [{ ...out, km: 30, t: { ...climbing, track: 180 } }],
    [{ ...loop, km: 200, t: { track: 0 } }],
  );
  expect(board.departures).toHaveLength(1);
  expect(board.inbound).toEqual([]);
});

test("the log keeps airports apart", () => {
  const log = new DepartureLog();
  log.observe(
    input([{ id: "000001", from: "EDDF", to: "EGLL", km: 12, t: climbing }]),
  );
  log.observe(input([], { airport: LHR }));
  expect(log.at(LHR)).toEqual([]);
  expect(log.at(FRA)).toHaveLength(1);
});

/** Seen parked at FRA; then the board shows LHR for `awayS` seconds. */
function parkedThenAway(awayS: number): DepartureLog {
  const log = new DepartureLog();
  const parked = { id: "000001", cs: "DLH1", km: 1, t: { onGround: true } };
  log.observe(input([parked]));
  // It leaves the feed meanwhile.
  for (let s = 5; s < awayS; s += 5)
    log.observe(input([], { airport: LHR, atS: NOW + s }));
  return log;
}

test("an aircraft parked before an airport switch that comes back on another flight is inbound", () => {
  const back = { id: "000001", cs: "DLH2", from: "EGLL", to: "EDDF" };
  const log = parkedThenAway(3 * 3600);
  const states: Partial<Plane>[] = [
    { km: 20, t: { altitude: 6000, verticalRate: -1200 } },
    { km: 10, t: { altitude: 3000, verticalRate: -800 } },
  ];
  states.forEach((state, i) => {
    const now = input([{ ...back, ...state }], {
      atS: NOW + 3 * 3600 + i * 5,
    });
    log.observe(now);
    const board = airportBoard(now, log.at(FRA));
    expect(board.departures).toEqual([]);
    expect(board.inbound).toMatchObject([{ callsign: "DLH2" }]);
  });
});

test("a short look at another airport does not lose a takeoff", () => {
  const log = parkedThenAway(60);
  log.observe(
    input([{ id: "000001", cs: "DLH1", km: 5, t: climbing }], {
      atS: NOW + 60,
    }),
  );
  expect(log.at(FRA)).toMatchObject([
    { icao24: "000001", basis: "ground-to-air", atS: NOW + 60 },
  ]);
});

test("the coverage counts the airborne aircraft near the airport without a route", () => {
  const { coverage } = airportBoard(
    input([
      { id: "000001", from: "EGLL", to: "EDDF", km: 50 },
      { id: "000002", km: 50 },
      { id: "000003", from: "EGLL", km: 60 }, // half a route is none
      { id: "000004", km: 500 },
      { id: "000005", km: 1, t: { onGround: true } },
    ]),
    [],
  );
  expect(coverage).toMatchObject({ near: 3, nearWithoutRoute: 2 });
});
