// The Explorer's select(): what a pick on the map does to the details card.
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { toTrace } from "../src/data/live/trace.ts";
import type { Flight, FlightSource, TraceResult } from "../src/data.ts";
import { SimSource, StubLiveSource } from "../src/data.ts";
import { lastTraceTime } from "../src/features/playback/scrub.ts";
import fixture from "../../contracts/fixtures/v1/trace.json";
import type { TraceResponse } from "../src/api/types.ts";

let Explorer: typeof import("../src/state/explorer.svelte.ts").Explorer;
beforeAll(async () => {
  // The Explorer reads media queries when it is made.
  globalThis.matchMedia ??= (() => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof matchMedia;
  ({ Explorer } = await import("../src/state/explorer.svelte.ts"));
});

describe("Explorer select", () => {
  test("a pick that hits no aircraft leaves a closed card closed", () => {
    const app = new Explorer(new SimSource());
    const selected = app.selected;
    expect(selected).toBeDefined();
    app.open = false;
    // A tap on empty map: the gestures pass no flight.
    app.select(undefined, true);
    expect(app.open).toBe(false);
    expect(app.selected).toBe(selected);
  });

  test("a pick that hits no aircraft leaves an open card open", () => {
    const app = new Explorer(new SimSource());
    const selected = app.selected;
    app.select(undefined);
    expect(app.open).toBe(true);
    expect(app.selected).toBe(selected);
  });

  test("a pick of an aircraft opens a closed card", () => {
    const app = new Explorer(new SimSource());
    const other = app.flights[1];
    app.open = false;
    app.select(other, true);
    expect(app.open).toBe(true);
    expect(app.selected).toBe(other);
  });
});

// Flight mode: a pick of the tracked aircraft drawn at its trace position.
const trace = toTrace(fixture as TraceResponse);
const LIVE_T = lastTraceTime(trace) + 1000;
const tracked: Flight = {
  icao24: "3c6444",
  callsign: "DLH4AB",
  position: () => ({
    lat: 42,
    lon: -2.5,
    altitude: 36000,
    heading: 215,
    speed: 450,
  }),
};

describe("Explorer select of the scrubbed aircraft", () => {
  afterEach(() => vi.useRealTimers());

  /** Flight mode with a found trace, scrubbed back; `gone`: the aircraft then left the feed. */
  async function scrubbedBack(gone: boolean) {
    vi.useFakeTimers();
    vi.setSystemTime((LIVE_T + 35) * 1000);
    const pending: ((r: TraceResult) => void)[] = [];
    const base = new StubLiveSource();
    let flights: readonly Flight[] = [...base.flights(), tracked];
    const source: FlightSource = {
      label: base.label,
      capabilities: base.capabilities,
      flights: () => flights,
      renderDelayS: () => 35,
      subscribe: () => () => {},
      trace: () => new Promise<TraceResult>((answer) => pending.push(answer)),
    };
    const app = new Explorer(source);
    app.select(tracked);
    app.track("3c6444");
    pending[0]({ kind: "found", trace });
    await vi.advanceTimersByTimeAsync(0);
    app.tick(0);
    const [, leg] = trace.legs;
    app.scrubTo((leg.t[1] + leg.t[2]) / 2);
    if (gone) {
      flights = base.flights();
      app.update();
    }
    app.tick(0);
    const drawn = app.shownFlights.find((f) => f.icao24 === "3c6444")!;
    expect(drawn).not.toBe(tracked);
    return { app, drawn };
  }

  test("opens a closed card and keeps it open", async () => {
    const { app, drawn } = await scrubbedBack(false);
    app.open = false;
    app.select(drawn, true);
    expect(app.open).toBe(true);
    expect(app.selected).toBe(tracked);
    expect(app.mode.kind).toBe("flight");
    // The next frames and a feed update do not close it again.
    app.tick(0.016);
    app.update();
    app.tick(0.016);
    expect(app.open).toBe(true);
    expect(app.selected).toBe(tracked);
  });

  test("changes nothing while the aircraft is not in the live feed", async () => {
    // The feed update that lost the aircraft cleared the selection, and the
    // next one would clear it again: the card would open and then close.
    const { app, drawn } = await scrubbedBack(true);
    expect(app.selected).toBeUndefined();
    app.open = false;
    app.select(drawn, true);
    expect(app.open).toBe(false);
    expect(app.selected).toBeUndefined();
    expect(app.mode.kind).toBe("flight");
  });
});
