// The Explorer's flight mode state: "View flight history" and the trace request.
import { beforeAll, describe, expect, test } from "vitest";
import type { Flight, FlightSource, Route, TraceResult } from "../src/data.ts";
import { StubLiveSource, SimSource } from "../src/data.ts";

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

/** A live source whose trace requests the test answers by hand. */
function tracingSource(route?: Route) {
  const pending: { icao24: string; answer: (r: TraceResult) => void }[] = [];
  const base = new StubLiveSource();
  const source: FlightSource = {
    label: base.label,
    capabilities: base.capabilities,
    flights: (): readonly Flight[] => base.flights(),
    subscribe: (l) => base.subscribe(l),
    trace: (icao24) =>
      new Promise<TraceResult>((answer) => pending.push({ icao24, answer })),
    ...(route
      ? {
          details: async () => ({
            kind: "found" as const,
            details: { route, sources: [] },
          }),
        }
      : {}),
  };
  return { source, pending };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("Explorer flight mode", () => {
  test("tracking needs live mode and a source with history", () => {
    expect(new Explorer(new SimSource()).canTrack).toBe(false);
    expect(new Explorer(new StubLiveSource()).canTrack).toBe(false);
    const app = new Explorer(tracingSource().source);
    expect(app.canTrack).toBe(true);
    app.track("3c6444");
    // Already in flight mode: the button hides.
    expect(app.canTrack).toBe(false);
  });

  test("enters flight mode, loads the trace, and leaves back to live", async () => {
    const { source, pending } = tracingSource();
    const app = new Explorer(source);
    app.track("3c6444");
    expect(app.mode).toEqual({
      kind: "flight",
      icao24: "3c6444",
      speed: 1,
      at: null,
    });
    expect(app.trace).toEqual({ icao24: "3c6444" });
    expect(app.traceAttribution).toEqual([]);
    expect(pending.map((p) => p.icao24)).toEqual(["3c6444"]);
    pending[0].answer({ kind: "none" });
    await flush();
    expect(app.trace).toEqual({ icao24: "3c6444", result: { kind: "none" } });
    app.untrack();
    expect(app.mode).toEqual({ kind: "live" });
    expect(app.trace).toBeUndefined();
  });

  test("an answer that arrives after leaving or retrying is dropped", async () => {
    const { source, pending } = tracingSource();
    const app = new Explorer(source);
    app.track("3c6444");
    app.untrack();
    pending[0].answer({ kind: "none" });
    await flush();
    expect(app.trace).toBeUndefined();
    app.track("abcdef");
    app.loadTrace(); // retry
    pending[2].answer({
      kind: "unavailable",
      reason: "upstream",
      message: "down",
    });
    pending[1].answer({ kind: "none" });
    await flush();
    expect(app.trace?.result).toMatchObject({ reason: "upstream" });
  });

  test("a found trace is drawn and framed; leaving or reloading removes it", async () => {
    const { source, pending } = tracingSource();
    const app = new Explorer(source);
    const calls: string[] = [];
    app.scene = {
      setTrace: (t?: { icao24: string }) => calls.push(`set ${t?.icao24}`),
      frameTrace: () => calls.push("frame"),
      reset: () => calls.push("reset"),
    } as unknown as NonNullable<typeof app.scene>;
    app.track("3c6444");
    expect(app.shownTrace).toBeUndefined();
    const trace = {
      icao24: "3c6444",
      serverTime: 0,
      fetchedAt: 0,
      staleReason: null,
      sources: [],
      attribution: [],
      legs: [],
    };
    pending[0].answer({ kind: "found", trace });
    await flush();
    expect(app.shownTrace).toBe(trace);
    expect(calls).toEqual(["set 3c6444", "frame"]);
    // Reloading hides the old path until the new answer arrives.
    app.loadTrace();
    expect(app.shownTrace).toBeUndefined();
    pending[1].answer({ kind: "found", trace });
    await flush();
    expect(app.shownTrace).toBe(trace);
    app.untrack();
    expect(app.shownTrace).toBeUndefined();
    // No answer, no framing.
    app.track("abcdef");
    pending[2].answer({ kind: "none" });
    await flush();
    expect(app.shownTrace).toBeUndefined();
    expect(calls.filter((c) => c === "frame")).toHaveLength(2);
  });

  test("a live selection requests the trace once; View flight history reuses it", async () => {
    const route: Route = {
      from: { code: "TPA", city: "Tampa", point: [-82.53, 27.98] },
      to: { code: "LHR", city: "London", point: [-0.46, 51.47] },
    };
    const { source, pending } = tracingSource(route);
    const app = new Explorer(source);
    const flight = app.flights[0];
    app.select(flight, true);
    expect(app.routeLine).toBeUndefined(); // details still loading
    await flush();
    expect(app.routeLine?.kind).toBe("pending");
    expect(pending.map((p) => p.icao24)).toEqual([flight.icao24]);
    pending[0].answer({ kind: "none" });
    await flush();
    expect(app.routeLine).toMatchObject({ kind: "estimate", route });
    // Closing the card hides the line.
    app.open = false;
    expect(app.routeLine).toBeUndefined();
    app.open = true;
    app.track(flight.icao24);
    await flush();
    expect(pending).toHaveLength(1);
    expect(app.trace?.result).toEqual({ kind: "none" });
    expect(app.routeLine?.kind).toBe("tracked");
    // Deselecting removes the line.
    app.deselect();
    expect(app.routeLine).toBeUndefined();
  });
});
