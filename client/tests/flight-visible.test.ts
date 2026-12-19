// F-12: flight mode shows only the tracked aircraft, without dropping the others.
import { beforeAll, describe, expect, test } from "vitest";
import type { Flight, FlightSource, TraceResult } from "../src/data.ts";
import { StubLiveSource } from "../src/data.ts";
import type { Mode } from "../src/domain/playback.ts";
import { visibleFlights } from "../src/features/flight-mode/visible.ts";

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

const flight = (icao24: string) =>
  ({ icao24, callsign: icao24, position: () => ({}) }) as unknown as Flight;

describe("visibleFlights", () => {
  const list = [flight("a"), flight("b"), flight("c")];
  test("live and sim modes show every aircraft, as the same list", () => {
    expect(visibleFlights(list, { kind: "live" })).toBe(list);
    expect(visibleFlights(list, { kind: "sim", speed: 1 })).toBe(list);
  });
  test("flight mode shows only the tracked aircraft", () => {
    const mode: Mode = { kind: "flight", icao24: "b", speed: 1, at: null };
    expect(visibleFlights(list, mode)).toEqual([list[1]]);
    // The input is untouched.
    expect(list).toHaveLength(3);
  });
  test("a tracked aircraft that is not in the list shows nothing", () => {
    const mode: Mode = { kind: "flight", icao24: "z", speed: 1, at: 5 };
    expect(visibleFlights(list, mode)).toEqual([]);
  });
});

/** The stub live source, with trace requests that never answer. */
function tracingSource(): FlightSource {
  const base = new StubLiveSource();
  return {
    label: base.label,
    capabilities: base.capabilities,
    flights: () => base.flights(),
    subscribe: (l) => base.subscribe(l),
    trace: () => new Promise<TraceResult>(() => {}),
  };
}

describe("Explorer in flight mode", () => {
  test("hides the other aircraft from the scene but keeps them in state", () => {
    const app = new Explorer(tracingSource());
    const all = app.flights;
    expect(all.length).toBe(3);
    expect(app.shownFlights).toBe(all);
    app.track("a00002");
    expect(app.shownFlights.map((f) => f.icao24)).toEqual(["a00002"]);
    // The store keeps every aircraft, and updates still reach them.
    expect(app.flights).toBe(all);
    app.update();
    expect(app.flights.length).toBe(3);
    expect(app.shownFlights.map((f) => f.icao24)).toEqual(["a00002"]);
    // Scrubbing keeps the filtered list.
    const shown = app.shownFlights;
    app.dispatch({ type: "scrub", at: 1 });
    expect(app.shownFlights).toBe(shown);
    // Leaving shows them all again.
    app.untrack();
    expect(app.shownFlights).toBe(app.flights);
  });

  test("selecting another aircraft (search) leaves flight mode", () => {
    const app = new Explorer(tracingSource());
    const [first, second] = app.flights;
    app.select(first);
    app.track(first.icao24);
    // Picking the tracked aircraft itself stays in flight mode.
    app.select(first);
    expect(app.mode.kind).toBe("flight");
    app.select(second);
    expect(app.mode).toEqual({ kind: "live" });
    expect(app.selected).toBe(second);
    expect(app.trace).toBeUndefined();
    expect(app.shownFlights).toBe(app.flights);
  });
});
