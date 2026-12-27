// F-24: the statistics of the region, counted from what the map has, and the
// server's global statistics in the same shape.
import { describe, expect, test } from "vitest";
import { ApiClient, statsProblem } from "../src/api/client.ts";
import type { StatsResponse } from "../src/api/types.ts";
import { StatsLoader, toStats } from "../src/data/live/stats.ts";
import type { Flight, Telemetry } from "../src/domain/flight.ts";
import { loadCountryAt } from "../src/features/stats/countries.ts";
import { StatsTally, type Observation } from "../src/features/stats/tally.ts";
import {
  ageText,
  boxText,
  clockText,
  coverageText,
  noEmergencyText,
} from "../src/features/stats/text.ts";
import fixtureJson from "../../contracts/fixtures/v1/stats.json";

const fixture = fixtureJson as StatsResponse;

function flight(icao24: string, callsign?: string, model?: string): Flight {
  return {
    icao24,
    callsign: callsign ?? icao24.toUpperCase(),
    meta: model ? { model } : undefined,
    position: () => ({ lat: 0, lon: 0, altitude: 0, heading: 0 }),
  };
}
const at = (
  lat: number,
  lon: number,
  telemetry: Telemetry = {},
): Observation => ({ lat, lon, onGround: false, ...telemetry });
const FEET = 1 / 0.3048;
const KNOTS = 3600 / 1852;

describe("StatsTally", () => {
  test("counts the sky of the contract fixture as the server does", async () => {
    const tally = new StatsTally(await loadCountryAt());
    const sky: [Flight, Observation][] = fixture.fastest.map((a) => [
      flight(a.icao24, a.callsign ?? undefined, a.type ?? undefined),
      at(a.lat, a.lon, {
        altitude: a.alt === null ? undefined : Math.round(a.alt * FEET),
        speed: a.gs! * KNOTS,
      }),
    ]);
    sky.push([
      flight("a1b2c3"),
      at(50.03, 8.57, { onGround: true, altitude: 364, speed: 0 }),
    ]);
    // Reported too long ago: counted, but in no other number.
    sky.push([
      flight("4b1805", "SWR1", "A320"),
      at(47, 8, { stale: true, altitude: 45000, speed: 900 }),
    ]);
    for (const [f, o] of sky) tally.add(f, o);
    const { aircraft, emergencies: _none, ...counted } = tally.finish();
    const expected = toStats(fixture);
    expect(aircraft).toEqual({
      total: 6,
      airborne: 5,
      onGround: 1,
      groundUnknown: 0,
      stale: 1,
    });
    for (const key of [
      "categories",
      "operators",
      "types",
      "altitude",
      "speed",
      "countries",
    ] as const)
      expect(counted[key], key).toEqual(expected[key]);
    const ids = (list: readonly { icao24: string }[]) =>
      list.map((a) => a.icao24);
    expect(ids(counted.highest)).toEqual(ids(expected.highest));
    expect(ids(counted.fastest)).toEqual(ids(expected.fastest));
  });

  test("a missing value is in no extreme and no band, and is disclosed", () => {
    const tally = new StatsTally();
    tally.add(flight("000001"), at(0, 0));
    tally.add(flight("000002"), at(0, 0, { altitude: 5000 }));
    tally.add(flight("000003"), at(0, 0, { speed: 100 }));
    tally.add(flight("000004"), at(0, 0, { onGround: undefined, speed: 900 }));
    const s = tally.finish();
    expect(s.aircraft).toMatchObject({ total: 4, airborne: 3, onGround: 0 });
    expect(s.aircraft.groundUnknown).toBe(1);
    expect(s.highest.map((a) => a.icao24)).toEqual(["000002"]);
    // One that may stand on the ground is no fastest aircraft in the air.
    expect(s.fastest.map((a) => a.icao24)).toEqual(["000003"]);
    expect(s.altitude).toMatchObject({ known: 1, unknown: 3 });
    expect(s.speed).toMatchObject({ known: 2, unknown: 2 });
    expect(s.operators).toEqual({ known: 0, unknown: 3, top: [] });
    expect(s.types).toEqual({ known: 0, unknown: 4, top: [], military: [] });
    // No squawk is known, or not in the client's data: absent, not zero.
    expect(s.emergencies).toBeUndefined();
    expect(s.countries).toBeUndefined();
    expect(s.aircraft.withoutPosition).toBeUndefined();
  });

  test("the region lists the reported emergency squawks, as the server does", () => {
    const tally = new StatsTally();
    const sky: [string, string | undefined, Telemetry?][] = [
      ["000003", "7700"],
      ["000001", "7500", { onGround: true }],
      ["000002", "7600"],
      ["000004", "1000"],
      ["000005", undefined],
      // Too old to count, also with a code.
      ["000006", "7700", { stale: true }],
    ];
    for (const [icao24, squawk, telemetry] of sky)
      tally.add({ ...flight(icao24), squawk }, at(1, 2, telemetry));
    const e = tally.finish().emergencies!;
    expect(e).toMatchObject({ known: 4, unknown: 1, count: 3 });
    expect(e.aircraft.map((a) => [a.icao24, a.squawk])).toEqual([
      ["000001", "7500"],
      ["000002", "7600"],
      ["000003", "7700"],
    ]);
  });

  test("a long list of emergencies is cut at 20, and counts them all", () => {
    const tally = new StatsTally();
    for (let i = 0; i < 25; i++)
      tally.add({ ...flight(`0000${i + 10}`), squawk: "7700" }, at(0, 0));
    const e = tally.finish().emergencies!;
    expect(e.count).toBe(25);
    expect(e.aircraft).toHaveLength(20);
  });

  test("a band holds its lower end, as the filter does", () => {
    const tally = new StatsTally();
    const altitudes = [-200, 9999, 10000, 29999, 30000, 40000];
    const speeds = [0, 99.9, 100, 250, 400, 500];
    altitudes.forEach((altitude, i) =>
      tally.add(flight(`00000${i}`), at(0, 0, { altitude, speed: speeds[i] })),
    );
    const s = tally.finish();
    expect(s.altitude.bands).toEqual([
      { id: "ground", count: 0 },
      { id: "0-10000", count: 2 },
      { id: "10000-20000", count: 1 },
      { id: "20000-30000", count: 1 },
      { id: "30000-40000", count: 1 },
      { id: "40000-", count: 1 },
    ]);
    expect(s.speed.bands.map((b) => b.count)).toEqual([2, 1, 1, 1, 1]);
  });

  test("lists stay short and in order for a full sky", () => {
    const tally = new StatsTally();
    const letter = (n: number) => String.fromCharCode(65 + n);
    // Operator number n (0 to 24) has n + 1 aircraft.
    let i = 0;
    for (let n = 0; n < 25; n++)
      for (let k = 0; k <= n; k++, i++)
        tally.add(
          flight(
            i.toString(16).padStart(6, "0"),
            `Q${letter(n)}Q${k}`,
            `T${n}`,
          ),
          at(0, 0, { altitude: i, speed: i }),
        );
    const s = tally.finish();
    expect(s.operators.known).toBe(325);
    expect(s.operators.top.map((o) => o.count)).toEqual([
      25, 24, 23, 22, 21, 20, 19, 18, 17, 16,
    ]);
    expect(s.operators.top[0].code).toBe("QYQ");
    expect(s.types.top).toHaveLength(10);
    expect(s.highest.map((a) => a.altitude)).toEqual([324, 323, 322, 321, 320]);
    expect(s.fastest).toHaveLength(5);
  });
});

describe("global statistics", () => {
  test("the contract fixture in the client's units", () => {
    const s = toStats(fixture);
    expect(s.snapshotTime).toBe(fixture.snapshot_time);
    expect(s.ageS).toBeCloseTo(3.4);
    expect(s.aircraft).toEqual({
      total: 6,
      airborne: 5,
      onGround: 1,
      groundUnknown: 0,
      stale: 1,
      withoutPosition: 1,
    });
    expect(s.highest[0]).toMatchObject({ callsign: "AAL100", altitude: 37000 });
    expect(s.fastest[0].speed).toBeCloseTo(500, 0);
    expect(s.emergencies!.aircraft[0].squawk).toBe("7700");
    // A missing altitude stays missing.
    expect(s.fastest.at(-1)!.altitude).toBeUndefined();
  });

  test("an unusable body is refused with a reason", () => {
    expect(statsProblem(fixture)).toBeNull();
    const broken: [string, unknown][] = [
      ["no object", null],
      ["version", { ...fixture, v: 2 }],
      ["time", { ...fixture, snapshot_time: null }],
      ["status", { ...fixture, status: "fine" }],
      ["counts", { ...fixture, aircraft: { total: 6 } }],
      ["group", { ...fixture, types: undefined }],
      ["list", { ...fixture, highest: {} }],
      ["entry", { ...fixture, fastest: [{ icao24: "3c6444" }] }],
      // A list of extremes or emergencies without the value it is about.
      [
        "highest without an altitude",
        { ...fixture, highest: [{ ...fixture.highest[0], alt: null }] },
      ],
      [
        "fastest without a speed",
        { ...fixture, fastest: [{ ...fixture.fastest[0], gs: null }] },
      ],
      [
        "emergency without a squawk",
        {
          ...fixture,
          emergencies: {
            ...fixture.emergencies,
            aircraft: [{ ...fixture.emergencies.aircraft[0], squawk: null }],
          },
        },
      ],
      [
        "band",
        { ...fixture, speed: { known: 1, unknown: 0, bands: [{ id: "x" }] } },
      ],
    ];
    for (const [what, body] of broken)
      expect(statsProblem(body), what).toBeTypeOf("string");
  });

  test("a snapshot that did not change keeps its data and gets older", async () => {
    const tags: (string | undefined)[] = [];
    const answers = [
      () =>
        new Response(JSON.stringify(fixture), {
          status: 200,
          headers: { ETag: '"a"' },
        }),
      () => new Response(null, { status: 304 }),
      () =>
        new Response(
          JSON.stringify({
            error: { code: "upstream_unavailable", message: "no snapshot" },
          }),
          { status: 503 },
        ),
      () => {
        throw new Error("offline");
      },
    ];
    let nowS = 1000;
    const loader = new StatsLoader(
      new ApiClient("/api/v1", async (url, init) => {
        expect(url).toBe("/api/v1/stats");
        const headers = new Headers(init?.headers);
        tags.push(headers.get("If-None-Match") ?? undefined);
        // Only /live counts viewers.
        expect(headers.has("X-Viewer-Id")).toBe(false);
        return answers.shift()!();
      }),
      () => nowS,
    );
    const first = await loader.load();
    expect(first).toMatchObject({ kind: "found", stats: { receivedS: 1000 } });
    nowS += 90;
    expect(await loader.load()).toEqual(first);
    expect(await loader.load()).toMatchObject({ kind: "unavailable" });
    expect(await loader.load()).toMatchObject({ kind: "unavailable" });
    expect(tags).toEqual([undefined, '"a"', '"a"', '"a"']);
  });
});

test("the texts disclose the age, the area and what is unknown", () => {
  expect(clockText(fixture.snapshot_time)).toBe("14:50:05");
  expect([-3, 89, 91, 7200].map(ageText)).toEqual([
    "0 s old",
    "89 s old",
    "2 min old",
    "2 h old",
  ]);
  expect(boxText([-5, -1.25, 12, 53])).toBe("1.3°S to 53.0°N, 5.0°W to 12.0°E");
  expect(coverageText("Operator", { known: 999, unknown: 1 })).toBe(
    "Operator known for 999 of 1,000 aircraft (99%); 1 unknown.",
  );
  expect(coverageText("Type", { known: 0, unknown: 0 })).toBe(
    "Type: no aircraft.",
  );
});

test("no emergency is claimed only of the squawks that are known", () => {
  expect(noEmergencyText({ known: 0, unknown: 1 })).toMatch(
    /no squawks are available/i,
  );
  expect(noEmergencyText({ known: 0, unknown: 0 })).toMatch(
    /no squawks are available/i,
  );
  const some = noEmergencyText({ known: 3, unknown: 2 });
  expect(some).toMatch(/none reported/i);
  expect(some).toMatch(/with a known squawk/);
});
