// F-17: which aircraft are in the circle, how they rank, and what the panel
// says about gaps. Expected distances use 1° of latitude = 69.09 miles
// (R = 6,371,008.8 m); expected times use distance / ground speed.
import { describe, expect, test } from "vitest";
import type { AircraftDetails, Flight, Telemetry } from "../src/data.ts";
import {
  circleCoverage,
  nearbyAircraft,
  type Fix,
} from "../src/features/overhead/nearby.ts";
import {
  altitudeText,
  bearingText,
  closestText,
  milesText,
  overheadStatus,
} from "../src/features/overhead/text.ts";

const HERE: Fix = { lat: 0, lon: 0, accuracyM: 20 };

interface Plane extends Telemetry {
  lat: number;
  lon: number;
  opacity?: number;
  meta?: Flight["meta"];
}
const plane = (icao24: string, p: Plane): Flight => ({
  icao24,
  callsign: icao24.toUpperCase(),
  meta: p.meta,
  route: null,
  position: () => ({
    lat: p.lat,
    lon: p.lon,
    altitude: p.altitude ?? 0,
    altitudeKnown: p.altitude !== undefined,
    heading: p.track ?? 0,
    speed: p.speed,
    opacity: p.opacity,
  }),
  telemetry: () => p,
});
const search = (
  flights: Flight[],
  radiusMi: 25 | 50 = 25,
  extra: {
    fix?: Fix;
    behindS?: number;
    details?: (id: string) => AircraftDetails | undefined;
  } = {},
) =>
  nearbyAircraft(flights, {
    fix: HERE,
    radiusMi,
    position: (f) => f.position(1000),
    telemetry: (f) => f.telemetry?.(1000),
    behindS: 35,
    ...extra,
  });
const find = (...args: Parameters<typeof search>) => search(...args).candidates;
const ids = (list: { icao24: string }[]) => list.map((c) => c.icao24);

describe("the circle", () => {
  test("is round: a corner of its box is outside; 50 miles takes more", () => {
    const list = [
      plane("north", { lat: 0.3, lon: 0, altitude: 30000 }), // 20.7 mi
      plane("corner", { lat: 0.3, lon: 0.3, altitude: 30000 }), // 29.3 mi
      plane("far", { lat: 0.7, lon: 0, altitude: 30000 }), // 48.4 mi
      plane("out", { lat: 0.75, lon: 0, altitude: 30000 }), // 51.8 mi
    ];
    expect(ids(find(list, 25))).toEqual(["north"]);
    expect(ids(find(list, 50)).sort()).toEqual(["corner", "far", "north"]);
    expect(find(list, 25)[0].distanceMi).toBeCloseTo(20.728, 2);
  });

  test("a fresh aircraft near it that is not drawn yet is pending", () => {
    const hidden = { lon: 0, opacity: 0, altitude: 30000 };
    const near = plane("near", { ...hidden, lat: 0.3 });
    expect(search([near])).toEqual({ candidates: [], pending: true });
    // Reported just outside, it may still be drawn inside: positions are late.
    expect(search([plane("a", { ...hidden, lat: 0.5 })]).pending).toBe(true);
    expect(search([plane("a", { ...hidden, lat: 2 })]).pending).toBe(false);
    expect(
      search([plane("a", { ...hidden, lat: 0.3, stale: true })]).pending,
    ).toBe(false);
    expect(search([plane("a", { ...hidden, lat: 0.3, opacity: 1 })])).toEqual({
      candidates: [expect.objectContaining({ icao24: "a" })],
      pending: false,
    });
  });

  test("works across the antimeridian", () => {
    const c = find([plane("a", { lat: 0, lon: -179.9, altitude: 1000 })], 25, {
      fix: { ...HERE, lon: 179.9 },
    });
    expect(c[0].distanceMi).toBeCloseTo(13.82, 1);
    expect(c[0].bearing).toBeCloseTo(90, 3);
  });

  test("gives the bearing from the user", () => {
    const at = (lat: number, lon: number) =>
      find([plane("a", { lat, lon })])[0].bearing;
    expect(at(0.1, 0)).toBeCloseTo(0, 3);
    expect(at(0, 0.1)).toBeCloseTo(90, 3);
    expect(at(-0.1, 0)).toBeCloseTo(180, 3);
    expect(at(0, -0.1)).toBeCloseTo(270, 3);
    // Exactly overhead there is no bearing.
    expect(at(0, 0)).toBeUndefined();
  });

  test("leaves out aircraft that are not drawn or have no valid position", () => {
    expect(
      find([
        plane("gone", { lat: 0, lon: 0, opacity: 0 }),
        plane("nan", { lat: NaN, lon: 0 }),
      ]),
    ).toEqual([]);
  });
});

describe("the projected closest approach", () => {
  // 20.7 mi east of the user's meridian, 3.45 mi north, flying east at 450 kt
  // (231.5 m/s): it crossed the meridian 144 s before the drawn position.
  const passed = { lat: 0.05, lon: 0.3, speed: 450, track: 90 };

  test("is in the past for an aircraft flying away, counted from real time", () => {
    const [c] = find([plane("a", { ...passed, altitude: 30000 })]);
    expect(c.closest!.distanceMi).toBeCloseTo(3.4546, 2);
    expect(c.closest!.agoS).toBeCloseTo(144.1 + 35, 0);
  });

  test("is left out while the aircraft still approaches, or passed too long ago", () => {
    const [coming] = find([
      plane("a", { ...passed, altitude: 30000, track: 270 }),
    ]);
    expect(coming.closest).toBeUndefined();
    // 0.3° at 100 kt takes 648 s.
    const [slow] = find([plane("a", { ...passed, speed: 100 })]);
    expect(slow.closest).toBeUndefined();
  });

  test.each([
    ["no speed", { speed: undefined }],
    ["no track", { track: undefined }],
    ["not moving", { speed: 0 }],
    ["stale", { motion: "stale" as const }],
    ["on the ground", { onGround: true }],
    ["an invalid speed", { speed: NaN }],
  ])("is left out with %s, and the aircraft stays listed", (_, missing) => {
    const [c] = find([plane("a", { ...passed, ...missing })]);
    expect(c.icao24).toBe("a");
    expect(c.closest).toBeUndefined();
    expect(c.distanceMi).toBeCloseTo(21.01, 1);
  });
});

describe("the ranking", () => {
  test("puts a recent close pass before an aircraft that is nearer now", () => {
    const list = [
      plane("nearer", {
        lat: 0.2,
        lon: 0,
        altitude: 30000,
        speed: 450,
        track: 180,
      }),
      plane("passed", {
        lat: 0.01,
        lon: 0.3,
        altitude: 30000,
        speed: 450,
        track: 90,
      }),
    ];
    expect(ids(find(list))).toEqual(["passed", "nearer"]);
  });

  test("puts the lower of two equally near aircraft first, unknown altitude last", () => {
    const at = { lat: 0.05, lon: 0 };
    const list = [
      plane("a-none", at),
      plane("b-high", { ...at, altitude: 30000 }),
      plane("c-low", { ...at, altitude: 3000 }),
    ];
    expect(ids(find(list))).toEqual(["c-low", "b-high", "a-none"]);
  });

  test("puts aircraft on the ground after every airborne one", () => {
    const list = [
      plane("parked", { lat: 0.001, lon: 0, onGround: true }),
      plane("flying", { lat: 0.3, lon: 0, altitude: 30000 }),
    ];
    expect(ids(find(list))).toEqual(["flying", "parked"]);
  });

  test("does not depend on the input order, also for equal aircraft", () => {
    const list = ["c", "a", "b"].map((id) =>
      plane(id, { lat: 0.1, lon: 0, altitude: 10000 }),
    );
    expect(ids(find(list))).toEqual(["a", "b", "c"]);
    expect(ids(find([...list].reverse()))).toEqual(["a", "b", "c"]);
  });
});

describe("what a candidate shows", () => {
  test("feed metadata, and details only if they are already loaded", () => {
    const f = plane("3c6444", {
      lat: 0.1,
      lon: 0,
      altitude: 35000,
      meta: { model: "A320", from: "EDDF", to: "LEMD" },
    });
    expect(find([f])[0]).toMatchObject({
      callsign: "3C6444",
      typeCode: "A320",
      typeName: undefined,
      operator: undefined,
      route: "EDDF → LEMD",
      altitudeFt: 35000,
    });
    const details = {
      operator: "Lufthansa",
      typeCode: "A20N",
      typeName: "Airbus A320-251N",
      route: null,
      sources: [],
    };
    expect(find([f], 25, { details: () => details })[0]).toMatchObject({
      operator: "Lufthansa",
      typeCode: "A20N",
      typeName: "Airbus A320-251N",
    });
  });

  test("loaded details with a model but no type code keep the feed's code", () => {
    const details = () => ({
      operator: "Lufthansa",
      typeName: "Airbus A320-214",
      route: null,
      sources: [],
    });
    const at = { lat: 0.1, lon: 0 };
    const meta = { model: "A320" };
    expect(
      find([plane("a", { ...at, meta })], 25, { details })[0],
    ).toMatchObject({
      operator: "Lufthansa",
      typeCode: "A320",
      typeName: "Airbus A320-214",
    });
    // Without a code in the feed either, only the model is known.
    expect(find([plane("a", at)], 25, { details })[0]).toMatchObject({
      operator: "Lufthansa",
      typeCode: undefined,
      typeName: "Airbus A320-214",
    });
  });

  test("a half-known route shows the unknown end; none is undefined", () => {
    const at = { lat: 0.1, lon: 0 };
    expect(find([plane("a", { ...at, meta: { from: "EDDF" } })])[0].route).toBe(
      "EDDF → ?",
    );
    expect(find([plane("a", at)])[0].route).toBeUndefined();
  });

  test("a complete loaded route replaces a partial feed route, not a complete one", () => {
    const at = { lat: 0.1, lon: 0 };
    const airport = (code: string) => ({
      code,
      city: code,
      point: [0, 0] as [number, number],
    });
    const details = () => ({
      route: { from: airport("FRA"), to: airport("MAD") },
      sources: [],
    });
    const route = (meta: Flight["meta"], known = true) =>
      find([plane("a", { ...at, meta })], 25, known ? { details } : {})[0]
        .route;
    expect(route({ from: "EDDF" })).toBe("FRA → MAD");
    expect(route({ to: "LEMD" })).toBe("FRA → MAD");
    expect(route(undefined)).toBe("FRA → MAD");
    expect(route({ from: "EDDF", to: "LEMD" })).toBe("EDDF → LEMD");
    // Nothing better is loaded: the known end still shows.
    expect(route({ from: "EDDF" }, false)).toBe("EDDF → ?");
    expect(route({ to: "LEMD" }, false)).toBe("? → LEMD");
  });

  test("texts", () => {
    expect(milesText(3.44)).toBe("3.4 mi");
    expect(milesText(23.6)).toBe("24 mi");
    expect(milesText(0.04)).toBe("< 0.1 mi");
    expect(bearingText(44.6)).toBe("NE 045°");
    expect(bearingText(359.8)).toBe("N 000°");
    expect(bearingText(undefined)).toBe("");
    expect(altitudeText({ altitudeFt: 35000, onGround: false })).toBe(
      "35,000 ft",
    );
    expect(altitudeText({ altitudeFt: undefined, onGround: true })).toBe(
      "On ground",
    );
    // A known altitude shows on the ground too (feet above sea level).
    expect(altitudeText({ altitudeFt: 5300, onGround: true })).toBe(
      "On ground · 5,300 ft",
    );
    expect(altitudeText({ altitudeFt: undefined, onGround: false })).toBe(
      "Altitude unknown",
    );
    // An inference: "projected", never "flew over".
    expect(closestText({ distanceMi: 1.23, agoS: 130 })).toBe(
      "Projected closest: about 1.2 mi, 2 min ago",
    );
    expect(closestText({ distanceMi: 1.23, agoS: 41 })).toBe(
      "Projected closest: about 1.2 mi, 40 s ago",
    );
  });
});

describe("coverage of the circle by the loaded data", () => {
  test("whole world, inside, partly outside, outside, not known", () => {
    expect(circleCoverage(null, HERE, 50)).toBe("full");
    expect(circleCoverage([-1, -1, 1, 1], HERE, 50)).toBe("full");
    // 25 mi = 0.362°, 50 mi = 0.724°.
    expect(circleCoverage([-0.5, -0.5, 0.5, 0.5], HERE, 25)).toBe("full");
    expect(circleCoverage([-0.5, -0.5, 0.5, 0.5], HERE, 50)).toBe("partial");
    expect(circleCoverage([10, 10, 20, 20], HERE, 50)).toBe("none");
    expect(circleCoverage(undefined, HERE, 50)).toBe("unknown");
  });

  test("a box near the circle's corner that the circle does not reach is outside", () => {
    // Both ranges overlap, but the nearest corner is 29.3 mi away.
    expect(circleCoverage([0.3, 0.3, 1, 1], HERE, 25)).toBe("none");
    expect(circleCoverage([-1, -1, -0.3, -0.3], HERE, 25)).toBe("none");
    expect(circleCoverage([0.3, 0.3, 1, 1], HERE, 50)).toBe("partial");
    // A corner 0.25° off on each axis is 24.4 mi away.
    expect(circleCoverage([0.25, 0.25, 1, 1], HERE, 25)).toBe("partial");
    // An edge is nearer than its corners: 20.7 mi and 27.6 mi away.
    expect(circleCoverage([0.3, -1, 1, 1], HERE, 25)).toBe("partial");
    expect(circleCoverage([0.4, -1, 1, 1], HERE, 25)).toBe("none");
    expect(circleCoverage([-1, 0.3, 1, 1], HERE, 25)).toBe("partial");
    expect(circleCoverage([-1, 0.4, 1, 1], HERE, 25)).toBe("none");
  });

  test("measures over the sphere: a side edge at high latitude, ±180° and a pole", () => {
    // At 80° N, 2° of longitude along the parallel is 24.0 mi; 2.2° is 26.4.
    const north = { ...HERE, lat: 80 };
    expect(circleCoverage([2, 70, 10, 89], north, 25)).toBe("partial");
    expect(circleCoverage([2.2, 70, 10, 89], north, 25)).toBe("none");
    // The box starts 0.2° (13.8 mi) or 0.4° (27.6 mi) across the line.
    const edge = { ...HERE, lon: 179.9 };
    expect(circleCoverage([-179.9, -5, -170, 5], edge, 25)).toBe("partial");
    expect(circleCoverage([-179.7, -5, -170, 5], edge, 25)).toBe("none");
    // 0.1° from the pole; the box on the far side starts at the pole, or
    // 0.4° beyond it (34.5 mi away).
    const pole = { ...HERE, lat: 89.9 };
    expect(circleCoverage([170, 80, 180, 90], pole, 25)).toBe("partial");
    expect(circleCoverage([170, 80, 180, 89.6], pole, 25)).toBe("none");
  });

  test("longitude degrees shrink away from the equator", () => {
    // At 60° N, 25 mi is 0.724° of longitude.
    const north = { ...HERE, lat: 60 };
    expect(circleCoverage([-0.6, 59, 0.6, 61], north, 25)).toBe("partial");
    expect(circleCoverage([-0.8, 59, 0.8, 61], north, 25)).toBe("full");
  });

  test("a circle over the antimeridian or a pole is never called full in a box", () => {
    const edge = { ...HERE, lon: 179.9 };
    expect(circleCoverage([170, -5, 180, 5], edge, 25)).toBe("partial");
    expect(circleCoverage([-180, -5, 180, 5], edge, 25)).toBe("full");
    const pole = { ...HERE, lat: 89.9 };
    expect(circleCoverage([-10, 80, 10, 90], pole, 25)).toBe("partial");
  });
});

describe("the status lines", () => {
  const ok = { status: "ok", attribution: [], ready: true } as const;
  const base = {
    feed: ok,
    coverage: "full",
    radiusMi: 25,
    count: 0,
    accuracyM: 20,
  } as const;

  test("an empty circle in complete, current data", () => {
    expect(overheadStatus(base)).toEqual({
      empty: "No aircraft in the live data within 25 miles of you right now.",
      notes: [],
    });
    expect(overheadStatus({ ...base, count: 3 })).toEqual({ notes: [] });
  });

  test("never claims an empty sky while the data is missing or old", () => {
    const connecting = { ...ok, status: "connecting", ready: false } as const;
    const offline = { ...ok, status: "error", ready: false } as const;
    const stale = { ...ok, status: "stale" } as const;
    expect(overheadStatus({ ...base, feed: connecting }).empty).toMatch(
      /^Waiting/,
    );
    expect(overheadStatus({ ...base, feed: undefined }).empty).toMatch(
      /^Waiting/,
    );
    for (const feed of [offline, stale]) {
      const s = overheadStatus({ ...base, feed });
      expect(s.empty).toBe("No up-to-date aircraft to show.");
      expect(s.notes[0]).toMatch(/^(Offline|Stale data)/);
    }
    // The list stays, with the warning.
    expect(overheadStatus({ ...base, feed: stale, count: 2 })).toMatchObject({
      notes: [expect.stringMatching(/^Stale data/)],
    });
  });

  test("positions held after a pause are not called current", () => {
    const held = overheadStatus({ ...base, held: true });
    expect(held.empty).toBe("No up-to-date aircraft to show.");
    expect(held.notes[0]).toMatch(/^Waiting for new positions/);
    expect(overheadStatus({ ...base, held: true, count: 2 }).notes[0]).toMatch(
      /^Waiting for new positions/,
    );
  });

  test("incomplete coverage is said with and without aircraft", () => {
    const partial = overheadStatus({ ...base, coverage: "partial" });
    expect(partial.empty).toBe(
      "No aircraft found in the loaded part of the 25-mile circle.",
    );
    expect(partial.notes[0]).toMatch(/^Incomplete/);
    expect(
      overheadStatus({ ...base, coverage: "partial", count: 1 }).notes[0],
    ).toMatch(/^Incomplete/);
    expect(overheadStatus({ ...base, coverage: "none" }).empty).toBe(
      "The live data loaded now does not cover your location.",
    );
  });

  test("an empty list with aircraft still to be drawn is loading", () => {
    expect(overheadStatus({ ...base, pending: true }).empty).toBe(
      "Loading aircraft…",
    );
    expect(overheadStatus({ ...base, pending: true, count: 1 })).toEqual({
      notes: [],
    });
    expect(overheadStatus({ ...base, pending: true, held: true }).empty).toBe(
      "No up-to-date aircraft to show.",
    );
  });

  test("a rough location is said", () => {
    expect(overheadStatus({ ...base, accuracyM: 16093 }).notes).toEqual([
      "Your location is only accurate to about 10 mi.",
    ]);
  });
});
