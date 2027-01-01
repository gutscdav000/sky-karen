import { describe, expect, test } from "vitest";
import { ApiClient, type Fetch } from "../src/api/client.ts";
import type { LiveResponse } from "../src/api/types.ts";
import {
  AircraftDetailsCache,
  DETAILS_MAX_ENTRIES,
  DETAILS_TTL_MS,
  toDetails,
} from "../src/data/live/aircraft.ts";
import { LiveSource } from "../src/data/live/source.ts";
import { mockLiveFetch } from "../src/data/live/mock.ts";
import aircraft from "../../contracts/fixtures/v1/aircraft.json";
import noRoute from "../../contracts/fixtures/v1/aircraft-no-route.json";
import notFound from "../../contracts/fixtures/v1/error-not_found.json";
import fullJson from "../../contracts/fixtures/v1/live-full.json";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

function fake(respond: (url: string) => Response | Promise<Response>) {
  const calls: string[] = [];
  const fetch: Fetch = async (url) => {
    calls.push(url);
    return respond(url);
  };
  return { calls, client: new ApiClient("/api/v1", fetch) };
}

describe("ApiClient.aircraft", () => {
  test("requests /aircraft/{icao24} and returns the body", async () => {
    const { calls, client } = fake(() => json(aircraft));
    expect(await client.aircraft("3c6444")).toEqual({
      kind: "data",
      body: aircraft,
    });
    expect(calls).toEqual(["/api/v1/aircraft/3c6444"]);
  });

  test("returns not_found for a 404 and rejects an invalid body", async () => {
    const missing = await fake(() => json(notFound, 404)).client.aircraft(
      "ffffff",
    );
    expect(missing).toMatchObject({
      kind: "error",
      status: 404,
      code: "not_found",
    });
    const bad = await fake(() => json({ icao24: 1 })).client.aircraft("3c6444");
    expect(bad).toMatchObject({ kind: "error", status: 0, code: "unknown" });
  });

  test("returns a network result when fetch throws", async () => {
    const { client } = fake(() => {
      throw new Error("offline");
    });
    expect(await client.aircraft("3c6444")).toEqual({
      kind: "network",
      message: "offline",
    });
  });
});

describe("toDetails", () => {
  test("maps the contract body to provider-neutral details", () => {
    expect(toDetails(aircraft as never)).toEqual({
      registration: "D-AIUA",
      typeCode: "A320",
      typeName: "Airbus A320-214",
      operator: "Lufthansa",
      route: {
        from: {
          code: "FRA",
          city: "Frankfurt am Main Airport",
          point: [8.57056, 50.03333],
        },
        to: {
          code: "MAD",
          city: "Adolfo Suárez Madrid–Barajas Airport",
          point: [-3.56264, 40.47193],
        },
      },
      sources: ["OpenSky Network", "ADSB.lol"],
    });
  });

  test("keeps a null route and leaves unknown fields out", () => {
    expect(toDetails(noRoute as never)).toEqual({
      registration: "N123AB",
      route: null,
      sources: ["OpenSky Network"],
    });
  });

  test("uses the ICAO code when an airport has no IATA code", () => {
    const body = structuredClone(aircraft);
    (body.route.from as { iata: string | null }).iata = null;
    (body.route.from as { name: string | null }).name = null;
    const d = toDetails(body as never);
    expect(d.route?.from).toMatchObject({ code: "EDDF", city: "EDDF" });
  });
});

describe("AircraftDetailsCache", () => {
  test("fetches an address once while its answer is fresh, also while a request runs", async () => {
    const { calls, client } = fake(() => json(aircraft));
    const cache = new AircraftDetailsCache({
      aircraft: (id) => client.aircraft(id),
    });
    expect(cache.loaded("3c6444")).toBeUndefined();
    const [a, b] = await Promise.all([
      cache.get("3c6444"),
      cache.get("3c6444"),
    ]);
    expect(a).toEqual(b);
    expect(a.kind).toBe("found");
    expect(await cache.get("3c6444")).toBe(a);
    expect(calls).toHaveLength(1);
    expect(cache.loaded("3c6444")?.registration).toBe("D-AIUA");
  });

  test("remembers a 404 as unknown aircraft", async () => {
    const { calls, client } = fake(() => json(notFound, 404));
    const cache = new AircraftDetailsCache({
      aircraft: (id) => client.aircraft(id),
    });
    expect(await cache.get("ffffff")).toEqual({ kind: "unknown" });
    expect(await cache.get("ffffff")).toEqual({ kind: "unknown" });
    expect(calls).toHaveLength(1);
  });

  test("does not keep failures, so the next selection retries", async () => {
    let fail = true;
    const { calls, client } = fake(() =>
      fail
        ? json(
            { error: { code: "upstream_unavailable", message: "down" } },
            503,
          )
        : json(aircraft),
    );
    const cache = new AircraftDetailsCache({
      aircraft: (id) => client.aircraft(id),
    });
    expect(await cache.get("3c6444")).toMatchObject({ kind: "unavailable" });
    fail = false;
    expect((await cache.get("3c6444")).kind).toBe("found");
    expect(calls).toHaveLength(2);
  });
});

describe("AircraftDetailsCache expiry and bound", () => {
  /** A cache whose clock the test moves; no real waiting. */
  function clocked(respond: (url: string) => Response | Promise<Response>) {
    const { calls, client } = fake(respond);
    const clock = { ms: 1_000_000 };
    return {
      calls,
      clock,
      cache: new AircraftDetailsCache(
        { aircraft: (id) => client.aircraft(id) },
        () => clock.ms,
      ),
    };
  }

  test("serves an entry for 5 minutes without a second request", async () => {
    const { calls, clock, cache } = clocked(() => json(aircraft));
    const first = await cache.get("3c6444");
    clock.ms += DETAILS_TTL_MS - 1;
    expect(await cache.get("3c6444")).toBe(first);
    expect(calls).toHaveLength(1);
    expect(DETAILS_TTL_MS).toBe(5 * 60 * 1000);
  });

  test("fetches again once an entry is 5 minutes old", async () => {
    let body: unknown = aircraft;
    const { calls, clock, cache } = clocked(() => json(body));
    expect((await cache.get("3c6444")).kind).toBe("found");
    clock.ms += DETAILS_TTL_MS;
    body = noRoute;
    expect(await cache.get("3c6444")).toMatchObject({
      kind: "found",
      details: { route: null },
    });
    expect(calls).toHaveLength(2);
    expect(cache.loaded("3c6444")?.registration).toBe("N123AB");
  });

  test("a remembered 404 expires too", async () => {
    const { calls, clock, cache } = clocked(() => json(notFound, 404));
    await cache.get("ffffff");
    clock.ms += DETAILS_TTL_MS;
    await cache.get("ffffff");
    expect(calls).toHaveLength(2);
  });

  test("does not keep a rejected request", async () => {
    let fail = true;
    const { calls, cache } = clocked(() => {
      if (fail) throw new Error("offline");
      return json(aircraft);
    });
    expect(await cache.get("3c6444")).toMatchObject({ kind: "unavailable" });
    expect(cache.size).toBe(0);
    fail = false;
    expect((await cache.get("3c6444")).kind).toBe("found");
    expect(calls).toHaveLength(2);
  });

  test("a failed refetch does not bring the expired answer back", async () => {
    let fail = false;
    const { calls, clock, cache } = clocked(() =>
      fail
        ? json({ error: { code: "x", message: "down" } }, 503)
        : json(aircraft),
    );
    await cache.get("3c6444");
    clock.ms += DETAILS_TTL_MS;
    fail = true;
    expect((await cache.get("3c6444")).kind).toBe("unavailable");
    expect((await cache.get("3c6444")).kind).toBe("unavailable");
    expect(calls).toHaveLength(3);
  });

  test("never holds more than its maximum; the oldest entry goes first", async () => {
    const { calls, cache } = clocked(() => json(aircraft));
    const id = (i: number) => i.toString(16).padStart(6, "0");
    for (let i = 0; i < DETAILS_MAX_ENTRIES + 10; i++) {
      await cache.get(id(i));
      expect(cache.size).toBeLessThanOrEqual(DETAILS_MAX_ENTRIES);
    }
    expect(cache.size).toBe(DETAILS_MAX_ENTRIES);
    expect(cache.loaded(id(0))).toBeUndefined();
    const before = calls.length;
    await cache.get(id(DETAILS_MAX_ENTRIES + 9));
    expect(calls).toHaveLength(before);
    await cache.get(id(0));
    expect(calls).toHaveLength(before + 1);
    expect(cache.size).toBe(DETAILS_MAX_ENTRIES);
  });

  test("fetches again when the callsign differs from the one it was fetched for", async () => {
    const { calls, cache } = clocked(() => json(aircraft));
    const first = await cache.get("3c6444", "DLH4AB");
    expect(await cache.get("3c6444", "DLH4AB")).toBe(first);
    // No callsign given: nothing to compare.
    expect(await cache.get("3c6444")).toBe(first);
    expect(calls).toHaveLength(1);
    await cache.get("3c6444", "DLH7XY");
    expect(calls).toHaveLength(2);
    await cache.get("3c6444", "DLH7XY");
    expect(calls).toHaveLength(2);
  });

  test("loaded details keep the airframe, but the route only for the same callsign and while fresh", async () => {
    const { calls, clock, cache } = clocked(() => json(aircraft));
    await cache.get("3c6444", "DLH4AB");
    const route = (callsign?: string) =>
      cache.loaded("3c6444", callsign)?.route;
    expect(route("DLH4AB")?.from.code).toBe("FRA");
    expect(route("DLH7XY")).toBeNull();
    expect(route("")).toBeNull();
    expect(route()).toBeNull();
    clock.ms += DETAILS_TTL_MS - 1;
    expect(route("DLH4AB")?.from.code).toBe("FRA");
    clock.ms += 1;
    expect(route("DLH4AB")).toBeNull();
    // Registration, type and operator belong to the airframe: they stay.
    expect(cache.loaded("3c6444", "DLH7XY")).toMatchObject({
      registration: "D-AIUA",
      operator: "Lufthansa",
    });
    expect(calls).toHaveLength(1);
  });

  test("a fresh answer about another flight than the one asked for has no route", async () => {
    // The feed says DLH7XY, but the answer still describes DLH4AB.
    let body: unknown = aircraft;
    const { calls, cache } = clocked(() => json(body));
    await cache.get("3c6444", "DLH7XY");
    expect(cache.loaded("3c6444", "DLH7XY")).toMatchObject({
      registration: "D-AIUA",
      operator: "Lufthansa",
      route: null,
    });
    // An answer that names no flight does not confirm one either.
    body = { ...aircraft, callsign: null };
    await cache.get("4ca1b2", "DLH4AB");
    expect(cache.loaded("4ca1b2", "DLH4AB")?.route).toBeNull();
    // Hiding the route asks for nothing.
    expect(calls).toHaveLength(2);
  });
});

describe("LiveSource telemetry and details", () => {
  function data(s: LiveSource, body: LiveResponse) {
    s.onPoll({
      kind: "data",
      body,
      sentS: body.server_time,
      receivedS: body.server_time,
    });
  }

  test("reports altitude, speed, vertical rate, source and motion state; missing values stay missing", () => {
    const s = new LiveSource({
      label: "test",
      client: new ApiClient("/api/v1", mockLiveFetch()),
    });
    const full = fullJson as LiveResponse;
    data(s, full);
    const [dlh, ryr, ground] = s.flights();
    expect(dlh.meta).toEqual({ model: "A320", from: "EDDF", to: "LEMD" });
    const t = 1797432601;
    const r = ryr.telemetry!(t);
    expect(r.altitude).toBe(Math.round(3352.8 / 0.3048));
    expect(r.speed).toBeCloseTo((154.3 * 3600) / 1852, 0);
    expect(r.verticalRate).toBeCloseTo(7.8 * 196.85, 0);
    expect(r.positionSource).toBe("MLAT");
    expect(r.onGround).toBe(false);
    // Past its last report, the aircraft is dead-reckoned.
    expect(dlh.telemetry!(t + 5).motion).toBe("predicted");
    const g = ground.telemetry!(t);
    expect(g.altitude).toBeUndefined();
    expect(g.verticalRate).toBeUndefined();
    expect(g.onGround).toBe(true);
    expect(g.positionSource).toBe("ADS-B");
    // Long after the last report, the aircraft is stale.
    expect(dlh.telemetry!(t + 90).motion).toBe("stale");
  });

  test("looks up details through the client and caches them", async () => {
    const s = new LiveSource({
      label: "test",
      client: new ApiClient("/api/v1", mockLiveFetch()),
    });
    expect(s.loadedDetails("3c6444")).toBeUndefined();
    const found = await s.details("3c6444");
    expect(found.kind).toBe("found");
    expect(s.loadedDetails("3c6444")?.operator).toBe("Lufthansa");
    expect(await s.details("a1b2c3")).toMatchObject({
      kind: "found",
      details: { route: null },
    });
    expect(await s.details("4ca1b2")).toEqual({ kind: "unknown" });
  });

  test("looks details up again after the feed reports a new callsign", async () => {
    const live = mockLiveFetch();
    const calls: string[] = [];
    const s = new LiveSource({
      label: "test",
      client: new ApiClient("/api/v1", (url, init) => {
        calls.push(url);
        return live(url, init);
      }),
    });
    const full = fullJson as LiveResponse;
    data(s, full);
    await s.details("3c6444");
    data(s, full);
    await s.details("3c6444");
    expect(calls).toHaveLength(1);
    const next = structuredClone(full);
    next.upd.cs[0] = "DLH7XY";
    data(s, next);
    expect(s.flights()[0].callsign).toBe("DLH7XY");
    await s.details("3c6444");
    expect(calls).toHaveLength(2);
  });
});
