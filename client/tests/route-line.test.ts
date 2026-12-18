// The route line of the selected live flight: the flown leg, the fallback,
// the segments that follow the aircraft, and the one trace request per
// selection that flight mode reuses.
import { describe, expect, test } from "vitest";
import { toTrace } from "../src/data/live/trace.ts";
import type { DetailsResult, Route } from "../src/domain/flight.ts";
import type { Trace, TraceResult } from "../src/domain/trace.ts";
import {
  flownLeg,
  routePlan,
  routeSegments,
} from "../src/features/route-line/route.ts";
import {
  RouteSelection,
  TRACE_REUSE_MS,
  type RouteSelectionState,
} from "../src/features/route-line/selection.ts";
import fixture from "../../contracts/fixtures/v1/trace.json";

const trace = toTrace(fixture as Parameters<typeof toTrace>[0]);
const route: Route = {
  from: { code: "FRA", city: "Frankfurt", point: [8.57056, 50.03333] },
  to: { code: "MAD", city: "Madrid", point: [-3.56264, 40.47193] },
};
const found: TraceResult = { kind: "found", trace };
const here = { lon: 2, lat: 45, altitude: 36000 };

/** The fixture with its last leg finished. */
const finished: Trace = {
  ...trace,
  legs: trace.legs.map((leg) => ({ ...leg, ongoing: false })),
};

describe("flown leg", () => {
  test("is the last leg while it is ongoing", () => {
    expect(flownLeg(trace)).toBe(trace.legs[1]);
  });
  test("none when the last leg is finished: that was an earlier flight", () => {
    expect(flownLeg(finished)).toBeUndefined();
  });
  test("none with fewer than two points", () => {
    const leg = { ...trace.legs[1], t: [1], lat: [1], lon: [1] };
    expect(flownLeg({ ...trace, legs: [leg] })).toBeUndefined();
  });
});

describe("route plan", () => {
  const plan = (
    r: Route | null | undefined,
    t?: TraceResult,
    tracked = false,
  ) => routePlan({ icao24: "3c6444", route: r, trace: t, tracked });

  test("no route, no line", () => {
    expect(plan(null, found)).toBeUndefined();
    expect(plan(undefined, found)).toBeUndefined();
  });
  test("the ongoing leg is drawn as flown, departure first", () => {
    const p = plan(route, found)!;
    expect(p.kind).toBe("flown");
    const leg = trace.legs[1];
    expect(p.flown![0]).toMatchObject({ lon: leg.lon[0], lat: leg.lat[0] });
    expect(p.flown!.at(-1)).toMatchObject({
      lon: leg.lon.at(-1),
      lat: leg.lat.at(-1),
    });
  });
  test("falls back to an estimate without a usable trace", () => {
    const answers: TraceResult[] = [
      { kind: "none" },
      { kind: "unavailable", reason: "upstream", message: "down" },
      { kind: "unavailable", reason: "budget", message: "spent" },
      { kind: "unavailable", reason: "error", message: "network" },
      { kind: "found", trace: finished },
    ];
    for (const answer of answers)
      expect(plan(route, answer)).toEqual({
        icao24: "3c6444",
        route,
        kind: "estimate",
      });
  });
  test("pending while the trace loads; tracked in flight mode", () => {
    expect(plan(route)?.kind).toBe("pending");
    expect(plan(route, found, true)?.kind).toBe("tracked");
  });
});

describe("route segments", () => {
  const ahead = {
    from: here,
    to: { lon: -3.56264, lat: 40.47193, altitude: 0 },
  };
  test("flown: from the leg's last point to the aircraft, then ahead", () => {
    const p = routePlan({ icao24: "x", route, trace: found, tracked: false })!;
    const leg = trace.legs[1];
    const s = routeSegments(p, { ...here, heading: 200 } as typeof here);
    expect(s.ahead).toEqual(ahead);
    expect(s.behind?.from).toMatchObject({
      lon: leg.lon.at(-1),
      lat: leg.lat.at(-1),
    });
    expect(s.behind?.to).toEqual(here);
  });
  test("estimate: from the origin on the ground to the aircraft", () => {
    const p = routePlan({
      icao24: "x",
      route,
      trace: { kind: "none" },
      tracked: false,
    })!;
    expect(routeSegments(p, here)).toEqual({
      behind: { from: { lon: 8.57056, lat: 50.03333, altitude: 0 }, to: here },
      ahead,
    });
  });
  test("pending and tracked: only the line ahead", () => {
    for (const trace of [undefined, found]) {
      const p = routePlan({ icao24: "x", route, trace, tracked: !!trace })!;
      expect(routeSegments(p, here)).toEqual({ ahead });
    }
  });
});

/** A source with controllable answers that counts its requests. */
function fakeSource() {
  const pending = new Map<string, (r: TraceResult) => void>();
  const s = {
    clock: 0,
    detailsCalls: [] as string[],
    traceCalls: [] as string[],
    routes: new Map<string, Route | null>([
      ["aaa111", route],
      ["bbb222", route],
      ["ccc333", null],
    ]),
    details(id: string): Promise<DetailsResult> {
      s.detailsCalls.push(id);
      const r = s.routes.get(id);
      return Promise.resolve(
        r === undefined
          ? { kind: "unknown" }
          : { kind: "found", details: { route: r, sources: [] } },
      );
    },
    trace(id: string): Promise<TraceResult> {
      s.traceCalls.push(id);
      return new Promise((done) => pending.set(id, done));
    },
    answer(id: string, r: TraceResult = found) {
      pending.get(id)!(r);
      pending.delete(id);
    },
  };
  return s;
}

const settle = () => new Promise((done) => setTimeout(done));

function selection() {
  const source = fakeSource();
  const states: (RouteSelectionState | undefined)[] = [];
  const sel = new RouteSelection(
    {
      details: (id) => source.details(id),
      trace: (id) => source.trace(id),
      now: () => source.clock,
    },
    (state) => states.push(state),
  );
  return { source, sel, states };
}

describe("route selection", () => {
  test("one trace request per selection, after the route is known", async () => {
    const { source, sel } = selection();
    sel.select("aaa111");
    expect(sel.state).toEqual({ icao24: "aaa111" });
    await settle();
    expect(sel.state).toEqual({ icao24: "aaa111", route });
    expect(source.traceCalls).toEqual(["aaa111"]);
    // Feed updates select the same aircraft again: nothing new.
    sel.select("aaa111");
    await settle();
    expect(source.traceCalls).toEqual(["aaa111"]);
    source.answer("aaa111");
    await settle();
    expect(sel.state).toEqual({ icao24: "aaa111", route, trace: found });
  });

  test("no trace request without a route, or in flight mode", async () => {
    const { source, sel } = selection();
    sel.select("ccc333");
    await settle();
    expect(sel.state).toEqual({ icao24: "ccc333", route: null });
    sel.select("dddddd");
    await settle();
    expect(sel.state).toEqual({ icao24: "dddddd", route: null });
    sel.select("aaa111", false);
    await settle();
    expect(source.traceCalls).toEqual([]);
  });

  test("an answer for an older selection is ignored", async () => {
    const { source, sel } = selection();
    sel.select("aaa111");
    await settle();
    sel.select("bbb222");
    await settle();
    source.answer("aaa111");
    await settle();
    expect(sel.state).toEqual({ icao24: "bbb222", route });
    sel.select(undefined);
    source.answer("bbb222");
    await settle();
    expect(sel.state).toBeUndefined();
  });

  test("details that arrive after a new selection do not start a trace", async () => {
    const { source, sel } = selection();
    sel.select("aaa111");
    sel.select(undefined);
    await settle();
    expect(sel.state).toBeUndefined();
    expect(source.traceCalls).toEqual([]);
  });

  test("flight mode and a new selection reuse a fresh answer", async () => {
    const { source, sel } = selection();
    sel.select("aaa111");
    await settle();
    const kept = sel.reuse("aaa111");
    expect(kept).toBeDefined();
    source.answer("aaa111");
    expect(await kept).toBe(found);
    sel.select(undefined);
    sel.select("aaa111");
    await settle();
    expect(source.traceCalls).toEqual(["aaa111"]);
    expect(sel.state?.trace).toBe(found);
    // After the server's cache time, a new selection asks again.
    source.clock = TRACE_REUSE_MS;
    expect(sel.reuse("aaa111")).toBeUndefined();
    sel.select(undefined);
    sel.select("aaa111");
    await settle();
    expect(source.traceCalls).toEqual(["aaa111", "aaa111"]);
  });

  test("a network error is not kept; flight mode answers are shared", async () => {
    const { source, sel } = selection();
    sel.select("aaa111");
    await settle();
    source.answer("aaa111", {
      kind: "unavailable",
      reason: "error",
      message: "Network error",
    });
    await settle();
    expect(sel.state?.trace?.kind).toBe("unavailable");
    expect(sel.reuse("aaa111")).toBeUndefined();
    // Flight mode requests it again and shares the answer.
    sel.share("aaa111", Promise.resolve(found));
    await settle();
    expect(sel.state?.trace).toBe(found);
    expect(sel.reuse("aaa111")).toBeDefined();
    // A failed flight mode refresh keeps the found trace on screen.
    sel.share(
      "aaa111",
      Promise.resolve({ kind: "unavailable", reason: "upstream", message: "" }),
    );
    await settle();
    expect(sel.state?.trace).toBe(found);
  });
});
