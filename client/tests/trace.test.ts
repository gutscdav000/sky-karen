import { describe, expect, test } from "vitest";
import { ApiClient, traceProblem, type Fetch } from "../src/api/client.ts";
import { loadTrace, toTrace } from "../src/data/live/trace.ts";
import { LiveSource } from "../src/data/live/source.ts";
import { mockLiveFetch } from "../src/data/live/mock.ts";
import { traceSummary } from "../src/domain/trace.ts";
import {
  credits,
  traceView,
  utcMinute,
  waitText,
} from "../src/features/flight-mode/view.ts";
import trace from "../../contracts/fixtures/v1/trace.json";
import traceStaleBudget from "../../contracts/fixtures/v1/trace-stale-budget.json";
import traceStaleUpstream from "../../contracts/fixtures/v1/trace-stale-upstream.json";
import notFound from "../../contracts/fixtures/v1/error-not_found.json";
import budget from "../../contracts/fixtures/v1/error-budget_exhausted.json";
import upstream from "../../contracts/fixtures/v1/error-upstream_unavailable.json";
import badRequest from "../../contracts/fixtures/v1/error-bad_request.json";

const json = (
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
) => new Response(JSON.stringify(body), { status, headers });

function fake(respond: (url: string) => Response | Promise<Response>) {
  const calls: string[] = [];
  const fetch: Fetch = async (url) => {
    calls.push(url);
    return respond(url);
  };
  return { calls, client: new ApiClient("/api/v1", fetch) };
}

describe("ApiClient.trace", () => {
  test("requests /aircraft/{icao24}/trace and returns the fixture bodies", async () => {
    for (const body of [trace, traceStaleBudget, traceStaleUpstream]) {
      const { calls, client } = fake(() => json(body));
      expect(await client.trace("3c6444")).toEqual({ kind: "data", body });
      expect(calls).toEqual(["/api/v1/aircraft/3c6444/trace"]);
    }
  });

  test("maps the error fixtures to codes, with retry_after_s for 503", async () => {
    const cases = [
      [notFound, 404, { code: "not_found" }],
      [budget, 503, { code: "budget_exhausted", retryAfterS: 3600 }],
      [upstream, 503, { code: "upstream_unavailable", retryAfterS: 60 }],
      [badRequest, 400, { code: "bad_request" }],
    ] as const;
    for (const [body, status, expected] of cases) {
      const r = await fake(() => json(body, status)).client.trace("3c6444");
      expect(r).toMatchObject({ kind: "error", status, ...expected });
      if (status !== 503) expect(r).not.toHaveProperty("retryAfterS");
    }
  });

  test("falls back to the Retry-After header", async () => {
    const body = { error: { code: "upstream_unavailable", message: "down" } };
    const r = await fake(() =>
      json(body, 503, { "Retry-After": "120" }),
    ).client.trace("3c6444");
    expect(r).toMatchObject({ code: "upstream_unavailable", retryAfterS: 120 });
  });

  test("returns a network result when fetch throws", async () => {
    const { client } = fake(() => {
      throw new Error("offline");
    });
    expect(await client.trace("3c6444")).toEqual({
      kind: "network",
      message: "offline",
    });
  });

  test("rejects bodies that break the contract", async () => {
    expect(traceProblem(trace)).toBeNull();
    expect(traceProblem(traceStaleBudget)).toBeNull();
    expect(traceProblem(traceStaleUpstream)).toBeNull();
    const broken: [string, (b: typeof trace) => void][] = [
      ["version", (b) => ((b as { v: number }).v = 2)],
      ["no legs", (b) => (b.legs = [])],
      ["empty attribution", (b) => (b.attribution = [])],
      ["short column", (b) => b.legs[0].lat.pop()],
      ["gnd value", (b) => (b.legs[1].gnd[0] = 2)],
      ["null time", (b) => ((b.legs[0].t as unknown[])[0] = null)],
      ["empty leg", (b) => (b.legs[0].t = [])],
      [
        "no fetched_at",
        (b) => delete (b as { fetched_at?: number }).fetched_at,
      ],
      [
        "fetched_at after server_time",
        (b) => (b.fetched_at = b.server_time + 1),
      ],
      [
        "unknown stale_reason",
        (b) => ((b as { stale_reason: unknown }).stale_reason = "late"),
      ],
      [
        "no stale_reason",
        (b) => delete (b as { stale_reason?: unknown }).stale_reason,
      ],
    ];
    for (const [name, breakIt] of broken) {
      const body = structuredClone(trace);
      breakIt(body);
      expect(traceProblem(body), name).not.toBeNull();
      const r = await fake(() => json(body)).client.trace("3c6444");
      expect(r, name).toMatchObject({ kind: "error", status: 0 });
    }
  });
});

describe("toTrace and loadTrace", () => {
  test("maps the fixture to the provider-neutral trace", () => {
    const t = toTrace(trace as never);
    expect(t.icao24).toBe("3c6444");
    expect(t.fetchedAt).toBe(1797436203.6);
    expect(t.staleReason).toBeNull();
    expect(t.attribution).toEqual(["ADSB.lol"]);
    expect(t.legs).toHaveLength(2);
    expect(t.legs[0]).toMatchObject({
      start: 1797391805,
      end: 1797400510,
      ongoing: false,
      alt: [null, 1524, 11277.6, null],
      trk: [null, 38.2, 47.9, 69.5],
      gnd: [true, false, false, true],
    });
    expect(t.legs[1].ongoing).toBe(true);
    expect(traceSummary(t)).toEqual({
      legs: 2,
      points: 8,
      start: 1797391805,
      end: 1797436202,
      ongoing: true,
    });
    expect(toTrace(traceStaleBudget as never)).toMatchObject({
      fetchedAt: 1797436210.2,
      staleReason: "budget",
    });
    expect(toTrace(traceStaleUpstream as never)).toMatchObject({
      fetchedAt: 1797436210.2,
      staleReason: "upstream",
    });
  });

  test("maps every answer to a trace result", async () => {
    const result = (respond: () => Response) =>
      loadTrace(fake(respond).client, "3c6444");
    expect(await result(() => json(trace))).toMatchObject({ kind: "found" });
    expect(await result(() => json(notFound, 404))).toEqual({ kind: "none" });
    expect(await result(() => json(budget, 503))).toEqual({
      kind: "unavailable",
      reason: "budget",
      message: budget.error.message,
      retryAfterS: 3600,
    });
    expect(await result(() => json(upstream, 503))).toMatchObject({
      reason: "upstream",
      retryAfterS: 60,
    });
    expect(await result(() => json(badRequest, 400))).toEqual({
      kind: "unavailable",
      reason: "error",
      message: badRequest.error.message,
    });
    expect(
      await result(() => {
        throw new Error("offline");
      }),
    ).toEqual({
      kind: "unavailable",
      reason: "error",
      message: "Network error: offline",
    });
  });

  test("the live source and the mock server answer trace requests", async () => {
    const s = new LiveSource({
      label: "test",
      client: new ApiClient("/api/v1", mockLiveFetch()),
    });
    expect(await s.trace("3c6444")).toMatchObject({
      kind: "found",
      trace: { icao24: "3c6444" },
    });
    expect(await s.trace("4ca1b2")).toEqual({ kind: "none" });
  });
});

describe("flight mode panel text", () => {
  const found = (body: unknown) => ({
    icao24: "3c6444",
    result: { kind: "found" as const, trace: toTrace(body as never) },
  });

  test("loading, no history, and unavailable states", () => {
    expect(traceView({ icao24: "3c6444" })).toEqual({
      kind: "loading",
      text: "Loading flight history…",
    });
    expect(traceView({ icao24: "3c6444", result: { kind: "none" } })).toEqual({
      kind: "none",
      text: "No history for this aircraft",
    });
    expect(
      traceView({
        icao24: "3c6444",
        result: {
          kind: "unavailable",
          reason: "budget",
          message: "spent",
          retryAfterS: 3600,
        },
      }),
    ).toEqual({
      kind: "unavailable",
      text: "Flight history budget spent for today",
      detail: "Try again in about 1 h.",
    });
    expect(
      traceView({
        icao24: "3c6444",
        result: {
          kind: "unavailable",
          reason: "upstream",
          message: "down",
          retryAfterS: 60,
        },
      }),
    ).toMatchObject({
      text: "Flight history unavailable",
      detail: "Try again in about 1 min.",
    });
    expect(
      traceView({
        icao24: "3c6444",
        result: { kind: "unavailable", reason: "error", message: "HTTP 500" },
      }),
    ).toMatchObject({
      text: "Flight history request failed",
      detail: "HTTP 500",
    });
  });

  test("a loaded trace shows legs, points and span; a stale one says why and how old", () => {
    const fresh = traceView(found(trace));
    expect(fresh).toEqual({
      kind: "found",
      text: "2 legs · 8 positions",
      span: "2026-12-16 03:30 – 2026-12-16 15:50 UTC",
      ongoing: "Last leg may still be in progress",
    });
    const budgetSpent = traceView(found(traceStaleBudget));
    expect(budgetSpent).toMatchObject({
      kind: "found",
      stale:
        "History as of 2026-12-16 15:50 UTC – today's history budget is spent",
    });
    expect(budgetSpent).not.toHaveProperty("ongoing");
    expect(traceView(found(traceStaleUpstream))).toMatchObject({
      kind: "found",
      stale: "History as of 2026-12-16 15:50 UTC – ADSB.lol unavailable",
    });
  });

  test("formats waits and minutes", () => {
    expect(waitText(0)).toBe("1 s");
    expect(waitText(45)).toBe("45 s");
    expect(waitText(300)).toBe("5 min");
    expect(waitText(5400)).toBe("1.5 h");
    expect(utcMinute(0)).toBe("1970-01-01 00:00");
  });

  test("credits every name once, ADSB.lol with its ODbL license", () => {
    expect(
      credits(["OpenSky Network"], ["ADSB.lol", "OpenSky Network"]),
    ).toEqual([
      { name: "OpenSky Network", href: "https://opensky-network.org/" },
      {
        name: "ADSB.lol",
        href: "https://adsb.lol/",
        license: {
          name: "ODbL",
          href: "https://opendatacommons.org/licenses/odbl/1-0/",
        },
      },
    ]);
    expect(credits(["Someone"])).toEqual([{ name: "Someone" }]);
  });
});
