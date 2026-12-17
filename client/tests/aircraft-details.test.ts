import { describe, expect, test } from "vitest";
import { ApiClient, type Fetch } from "../src/api/client.ts";
import type { LiveResponse } from "../src/api/types.ts";
import { AircraftDetailsCache, toDetails } from "../src/data/live/aircraft.ts";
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
  test("fetches each address once per session, also while a request runs", async () => {
    const { calls, client } = fake(() => json(aircraft));
    const cache = new AircraftDetailsCache(client);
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
    const cache = new AircraftDetailsCache(client);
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
    const cache = new AircraftDetailsCache(client);
    expect(await cache.get("3c6444")).toMatchObject({ kind: "unavailable" });
    fail = false;
    expect((await cache.get("3c6444")).kind).toBe("found");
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
});
