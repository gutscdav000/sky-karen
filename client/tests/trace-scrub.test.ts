// Flight mode scrubbing: the bar ↔ time mapping, the trace curve, gaps, the
import { EARTH_RADIUS_M } from "../src/domain/earth.ts";
// join to live, the Explorer's scrub state and the trace refresh.
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { toTrace } from "../src/data/live/trace.ts";
import type {
  Flight,
  FlightSource,
  Trace,
  TraceLeg,
  TraceResult,
} from "../src/data.ts";
import { StubLiveSource } from "../src/data.ts";
import {
  LIVE_SNAP,
  barFraction,
  lastTracePoint,
  lastTraceTime,
  playScrub,
  sampleTrace,
  scrubAt,
  scrubRange,
  timeAtFraction,
} from "../src/features/playback/scrub.ts";
import {
  MotionModel,
  angularDistance,
  fromLatLon,
} from "../src/motion/index.ts";
import { joinPoints } from "../src/rendering/trace/path.ts";
import fixture from "../../contracts/fixtures/v1/trace.json";
import type { TraceResponse } from "../src/api/types.ts";

const FT = 1 / 0.3048;
const KT = 3600 / 1852;
const R = EARTH_RADIUS_M;
const metres = (
  a: { lat: number; lon: number },
  b: { lat: number; lon: number },
) => angularDistance(fromLatLon(a.lat, a.lon), fromLatLon(b.lat, b.lon)) * R;

const trace = toTrace(fixture as TraceResponse);
const [leg1, leg2] = trace.legs;

/** A leg from columns; every point airborne unless `gnd` says otherwise. */
function leg(
  cols: Partial<TraceLeg> & Pick<TraceLeg, "t" | "lat" | "lon">,
): TraceLeg {
  const n = cols.t.length;
  return {
    start: cols.t[0],
    end: cols.t[n - 1],
    ongoing: false,
    alt: Array(n).fill(10000),
    gs: Array(n).fill(null),
    trk: Array(n).fill(null),
    gnd: Array(n).fill(false),
    ...cols,
  };
}
const traceOf = (...legs: TraceLeg[]): Trace => ({
  icao24: "3c6444",
  serverTime: 0,
  fetchedAt: 0,
  staleReason: null,
  sources: ["ADSB.lol"],
  attribution: ["ADSB.lol"],
  legs,
});

describe("scrub mapping", () => {
  test("the bar spans the first trace position to the live end", () => {
    const last = lastTraceTime(trace);
    expect(last).toBe(1797436202);
    expect(scrubRange(trace, last + 600)).toEqual({
      start: 1797391805,
      end: last + 600,
    });
    // Not live: the live end is the last trace position.
    expect(scrubRange(trace)).toEqual({ start: 1797391805, end: last });
    // A trace newer than the live draw time ends at its last position.
    expect(scrubRange(trace, last - 30).end).toBe(last);
  });

  test("bar position and time map both ways", () => {
    const r = { start: 1000, end: 5000 };
    for (const f of [0, 0.25, 0.5, 0.99, 1])
      expect(barFraction(timeAtFraction(f, r), r)).toBeCloseTo(f, 12);
    expect(timeAtFraction(0.5, r)).toBe(3000);
    expect(barFraction(-50, r)).toBe(0);
    expect(barFraction(9000, r)).toBe(1);
    expect(barFraction(5, { start: 5, end: 5 })).toBe(1);
  });

  test("the right end of the bar snaps to live", () => {
    const r = { start: 1000, end: 5000 };
    expect(scrubAt(5000, r)).toBeNull();
    expect(scrubAt(5000 - 4000 * LIVE_SNAP, r)).toBeNull();
    expect(scrubAt(5000 - 4000 * LIVE_SNAP - 1, r)).toBe(
      5000 - 4000 * LIVE_SNAP - 1,
    );
    expect(scrubAt(3000, r)).toBe(3000);
    expect(scrubAt(10, r)).toBe(1000);
  });

  test("playback advances at its speed and stops at the live end", () => {
    const r = { start: 1000, end: 5000 };
    expect(playScrub(2000, 0.5, 60, r)).toBe(2030);
    // A long frame (tab in the background) counts as one second, like the simulator.
    expect(playScrub(2000, 30, 10, r)).toBe(2010);
    expect(playScrub(4990, 1, 60, r)).toBeNull();
    expect(playScrub(500, 1, 1, r)).toBe(1001);
  });
});

describe("trace curve", () => {
  test("passes through every report", () => {
    for (const l of trace.legs)
      l.t.forEach((t, i) => {
        const s = sampleTrace(trace, t);
        const final = l === trace.legs.at(-1) && i === l.t.length - 1;
        expect(s.phase).toBe(final ? "end" : "leg");
        expect(
          metres(s.position, { lat: l.lat[i], lon: l.lon[i] }),
        ).toBeLessThan(0.01);
        const alt = l.alt[i];
        const ground = l.gnd[i] || alt === null;
        expect(s.position.altitude).toBeCloseTo(ground ? 0 : alt! * FT, 6);
      });
  });

  test("is the motion model's curve between reports", () => {
    // Reports 30 s apart, with speed and track: a Hermite segment.
    const l = leg({
      t: [1000, 1030],
      lat: [50, 50.02],
      lon: [8, 8.03],
      alt: [3000, 3300],
      gs: [120, 125],
      trk: [40, 46],
    });
    const model = new MotionModel({ delayS: 0, altRateWeight: 0 });
    l.t.forEach((t, i) =>
      model.ingest(
        "x",
        {
          t,
          lat: l.lat[i],
          lon: l.lon[i],
          alt: l.alt[i],
          gs: l.gs[i],
          trk: l.trk[i],
          vr: null,
        },
        t,
      ),
    );
    for (const tau of [1003, 1011.5, 1020, 1029]) {
      const [drawn] = model.frame(tau);
      const s = sampleTrace(traceOf(l), tau);
      expect(metres(s.position, drawn)).toBeLessThan(1e-6);
      expect(s.position.altitude).toBeCloseTo(drawn.alt * FT, 6);
      expect(s.position.heading).toBeCloseTo(drawn.heading, 6);
      expect(s.position.speed!).toBeCloseTo(drawn.speed * KT, 6);
    }
  });

  test("altitude is linear between reports, like the drawn path", () => {
    // 600 s apart, far over the Hermite limit: constant-speed great circle.
    const l = leg({ t: [0, 600], lat: [0, 0], lon: [0, 1], alt: [1000, 5000] });
    const s = sampleTrace(traceOf(l), 150);
    expect(s.position.altitude).toBeCloseTo(2000 * FT, 6);
    expect(s.position.lon).toBeCloseTo(0.25, 6);
    expect(s.position.heading).toBeCloseTo(90, 6);
    expect(s.ground).toBe(false);
  });

  test("between legs the aircraft holds the last position of the earlier leg", () => {
    const s = sampleTrace(trace, (leg1.end + leg2.start) / 2);
    expect(s.phase).toBe("gap");
    expect(s.position.lat).toBeCloseTo(leg1.lat.at(-1)!, 9);
    expect(s.position.lon).toBeCloseTo(leg1.lon.at(-1)!, 9);
    expect(s.position.altitude).toBe(0);
    expect(s.ground).toBe(true);
    expect(s.position.heading).toBe(69.5);
    expect(s.position.speed).toBeCloseTo(12.4 * KT, 9);
    // Before the first report: the first report.
    const first = sampleTrace(trace, leg1.start - 100);
    expect(first.position.lat).toBeCloseTo(leg1.lat[0], 9);
  });
});

describe("live end", () => {
  const last = lastTraceTime(trace);
  const live = {
    t: last + 1000,
    position: { lat: 42, lon: -2.5, altitude: 36000, heading: 215 },
  };

  test("the join runs from the last trace position to the live one", () => {
    const end = lastTracePoint(trace);
    const at = (t: number) => sampleTrace(trace, t, live);
    expect(at(last + 1).phase).toBe("join");
    expect(metres(at(last).position, end)).toBeLessThan(0.01);
    expect(metres(at(live.t - 1e-6).position, live.position)).toBeLessThan(1);
    // Halfway along the join in time is halfway along its great circle.
    const mid = at(last + 500).position;
    const path = joinPoints(end, live.position, 2)[1];
    expect(metres(mid, path)).toBeLessThan(100);
    expect(mid.altitude).toBeCloseTo((end.altitude + 36000) / 2, 3);
  });

  test("without live data the aircraft holds at the last trace position", () => {
    const s = sampleTrace(trace, last + 500);
    expect(s.phase).toBe("end");
    expect(metres(s.position, lastTracePoint(trace))).toBe(0);
  });

  test("the join's line ends at both positions", () => {
    const pts = joinPoints(lastTracePoint(trace), live.position, 48);
    expect(pts).toHaveLength(49);
    expect(metres(pts[0], lastTracePoint(trace))).toBeLessThan(0.01);
    expect(metres(pts[48], live.position)).toBeLessThan(0.01);
    expect(pts[48].altitude).toBe(36000);
  });
});

// The Explorer's scrub state and trace refresh.
let Explorer: typeof import("../src/state/explorer.svelte.ts").Explorer;
let TRACE_REFRESH_S: number;
beforeAll(async () => {
  globalThis.matchMedia ??= (() => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof matchMedia;
  ({ Explorer, TRACE_REFRESH_S } =
    await import("../src/state/explorer.svelte.ts"));
});

const LIVE_POS = {
  lat: 42,
  lon: -2.5,
  altitude: 36000,
  heading: 215,
  speed: 450,
};
const tracked: Flight = {
  icao24: "3c6444",
  callsign: "DLH4AB",
  position: () => LIVE_POS,
};

/** A live source with the tracked aircraft (unless `gone`) and hand-answered traces. */
function source(gone = false) {
  const pending: ((r: TraceResult) => void)[] = [];
  const base = new StubLiveSource();
  let flights: readonly Flight[] = gone
    ? base.flights()
    : [...base.flights(), tracked];
  const listeners = new Set<() => void>();
  const src: FlightSource = {
    label: base.label,
    capabilities: base.capabilities,
    flights: () => flights,
    renderDelayS: () => 35,
    subscribe: (l) => (listeners.add(l), () => listeners.delete(l)),
    trace: () => new Promise<TraceResult>((answer) => pending.push(answer)),
  };
  const leave = () => {
    flights = base.flights();
    listeners.forEach((l) => l());
  };
  return { src, pending, leave };
}
const flush = () => vi.advanceTimersByTimeAsync(0);
const LIVE_T = lastTraceTime(trace) + 1000;

describe("Explorer flight scrub", () => {
  afterEach(() => vi.useRealTimers());

  async function tracking(gone = false) {
    vi.useFakeTimers();
    vi.setSystemTime((LIVE_T + 35) * 1000);
    const s = source(gone);
    const app = new Explorer(s.src);
    app.connect();
    app.track("3c6444");
    s.pending[0]({ kind: "found", trace });
    await flush();
    app.tick(0);
    return { app, ...s };
  }

  test("starts at the live end: drawn live, joined to the trace", async () => {
    const { app } = await tracking();
    expect(app.scrub).toMatchObject({
      at: null,
      t: LIVE_T,
      live: true,
      phase: "live",
      range: { start: leg1.start, end: LIVE_T },
    });
    expect(app.scrub!.position).toBe(LIVE_POS);
    expect(app.join).toEqual({ from: lastTracePoint(trace), to: LIVE_POS });
    // The live aircraft is drawn as it is.
    expect(app.drawnFlights).toBe(app.flights);
  });

  test("scrubbing back draws the tracked aircraft on its trace", async () => {
    const { app } = await tracking();
    app.select(tracked);
    const mid = (leg2.t[1] + leg2.t[2]) / 2;
    app.scrubTo(mid);
    app.tick(0);
    expect(app.mode).toMatchObject({ kind: "flight", at: mid });
    expect(app.scrub).toMatchObject({ at: mid, t: mid, phase: "leg" });
    const drawn = app.drawnSelected!;
    expect(drawn).not.toBe(tracked);
    expect(drawn.icao24).toBe("3c6444");
    expect(drawn.callsign).toBe("DLH4AB");
    expect(drawn.position(0)).toEqual(sampleTrace(trace, mid).position);
    // It replaces the live aircraft in the drawn list, once.
    const list = app.drawnFlights;
    expect(list.filter((f) => f.icao24 === "3c6444")).toEqual([drawn]);
    expect(app.drawnFlights).toBe(list);
    // Picking it on the globe selects the live aircraft.
    app.select(drawn, true);
    expect(app.selected).toBe(tracked);
    // A drag to the right end is live again.
    app.scrubTo(LIVE_T - 1);
    app.tick(0);
    expect(app.scrub?.phase).toBe("live");
    expect(app.drawnSelected).toBe(tracked);
  });

  test("plays at its speed, pauses, and reaches live", async () => {
    const { app } = await tracking();
    app.playing = true;
    // Pause at the live end holds that time.
    app.togglePlay();
    expect(app.playing).toBe(false);
    expect(app.mode).toMatchObject({ at: LIVE_T });
    expect(app.flightPlaying).toBe(false);
    app.scrubTo(leg2.start);
    app.tick(1);
    expect(app.scrub?.at).toBe(leg2.start);
    app.togglePlay();
    app.dispatch({ type: "speed" });
    app.dispatch({ type: "speed" }); // 60×
    app.tick(0.5);
    expect(app.scrub?.at).toBe(leg2.start + 30);
    expect(app.flightPlaying).toBe(true);
    app.toLive();
    app.tick(0.5);
    expect(app.scrub?.at).toBeNull();
    expect(app.flightPlaying).toBe(true);
  });

  test("a gap between legs and the join are scrub phases", async () => {
    const { app } = await tracking();
    app.scrubTo((leg1.end + leg2.start) / 2);
    app.tick(0);
    expect(app.scrub?.phase).toBe("gap");
    app.scrubTo(lastTraceTime(trace) + 100);
    app.tick(0);
    expect(app.scrub?.phase).toBe("join");
  });

  test("not in the live data: the live end is the last trace position", async () => {
    const { app } = await tracking(true);
    expect(app.scrub).toMatchObject({
      at: null,
      live: false,
      phase: "end",
      range: { end: lastTraceTime(trace) },
    });
    expect(app.join).toBeUndefined();
    // Another selected aircraft stays selected; without one, the tracked
    // aircraft is drawn as selected at its last position.
    expect(app.drawnSelected).toBe(app.selected);
    app.deselect();
    const drawn = app.drawnSelected!;
    expect(drawn.icao24).toBe("3c6444");
    expect(drawn.callsign).toBe("3C6444");
    expect(app.drawnFlights.at(-1)).toBe(drawn);
  });

  test("the aircraft leaving the feed moves the live end back", async () => {
    const { app, leave } = await tracking();
    app.scrubTo(lastTraceTime(trace) + 500); // on the join
    app.tick(0);
    expect(app.scrub?.phase).toBe("join");
    leave();
    app.tick(0);
    expect(app.scrub).toMatchObject({ at: null, live: false, phase: "end" });
  });

  test("refreshes the trace every 5 minutes and keeps the scrub position", async () => {
    const { app, pending } = await tracking();
    const frames: number[] = [];
    app.scene = {
      setTrace() {},
      frameTrace: () => frames.push(1),
      reset() {},
    } as unknown as NonNullable<typeof app.scene>;
    const at = leg2.t[2];
    app.scrubTo(at);
    await vi.advanceTimersByTimeAsync((TRACE_REFRESH_S - 1) * 1000);
    expect(pending).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(pending).toHaveLength(2);
    // While it loads, the old trace stays.
    expect(app.shownTrace).toBe(trace);
    // The server could not refresh it: an old cached copy still replaces the
    // shown trace, and the panel warns from its staleReason.
    const newer = {
      ...trace,
      serverTime: trace.serverTime + 300,
      staleReason: "upstream" as const,
    };
    pending[1]({ kind: "found", trace: newer });
    await flush();
    expect(app.shownTrace).toBe(newer);
    expect(app.mode).toMatchObject({ at });
    // A refresh does not move the camera.
    expect(frames).toEqual([]);
    // A failed refresh keeps the shown trace and tries again later.
    await vi.advanceTimersByTimeAsync(TRACE_REFRESH_S * 1000);
    pending[2]({ kind: "unavailable", reason: "budget", message: "spent" });
    await flush();
    expect(app.shownTrace).toBe(newer);
    await vi.advanceTimersByTimeAsync(TRACE_REFRESH_S * 1000);
    expect(pending).toHaveLength(4);
    // At the live end, a refresh stays at the live end.
    app.toLive();
    pending[3]({ kind: "found", trace });
    await flush();
    app.tick(0);
    expect(app.scrub?.at).toBeNull();
    // Leaving flight mode stops refreshing.
    app.untrack();
    await vi.advanceTimersByTimeAsync(TRACE_REFRESH_S * 3000);
    expect(pending).toHaveLength(4);
  });

  test("no refresh without a shown trace", async () => {
    vi.useFakeTimers();
    const s = source();
    const app = new Explorer(s.src);
    app.track("3c6444");
    s.pending[0]({ kind: "none" });
    await flush();
    await vi.advanceTimersByTimeAsync(TRACE_REFRESH_S * 2000);
    expect(s.pending).toHaveLength(1);
  });

  test("leaving flight mode returns the bar to live", async () => {
    const { app } = await tracking();
    app.scrubTo(leg2.start);
    app.tick(0);
    app.untrack();
    app.tick(0);
    expect(app.scrub).toBeUndefined();
    expect(app.join).toBeUndefined();
    expect(app.drawnFlights).toBe(app.flights);
    expect(app.delayS).toBe(35);
  });
});
