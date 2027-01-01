// Filters in the Explorer (F-23): what is drawn, picked and found, the
// selection, the requests to the server, and the time one change takes.
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { ApiClient } from "../src/api/client.ts";
import { BenchFeed } from "../src/bench/feed.ts";
import { SimSource, type Flight, type FlightSource } from "../src/data.ts";
import { LiveSource } from "../src/data/live/source.ts";
import {
  AircraftDetailsCache,
  DETAILS_TTL_MS,
} from "../src/data/live/aircraft.ts";
import { mockLiveFetch } from "../src/data/live/mock.ts";
import { toTrace } from "../src/data/live/trace.ts";
import type { TraceResponse } from "../src/api/types.ts";
import type { Position } from "../src/domain/flight.ts";
import type { TraceResult } from "../src/domain/trace.ts";
import {
  NO_FILTERS,
  type Filters,
} from "../src/features/flight-filter/filter.ts";
import { lastTraceTime } from "../src/features/playback/scrub.ts";
import FlightFilters from "../src/features/flight-filter/FlightFilters.svelte";
import { OrbitCamera } from "../src/rendering/camera/orbit.ts";
import {
  CHASE_BOX_HALF_DEG,
  boxAround,
  visibleHalfAngle,
} from "../src/rendering/camera/view-box.ts";
import type { Scene } from "../src/rendering/scene.ts";
import { PerspectiveCamera } from "three";
import { render } from "svelte/server";
import traceJson from "../../contracts/fixtures/v1/trace.json";

let Explorer: typeof import("../src/state/explorer.svelte.ts").Explorer;
beforeAll(async () => {
  globalThis.matchMedia ??= (() => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof matchMedia;
  ({ Explorer } = await import("../src/state/explorer.svelte.ts"));
});
afterEach(() => vi.useRealTimers());

const only = (patch: Partial<Filters>): Filters => ({
  ...NO_FILTERS,
  ...patch,
});
const ids = (list: readonly Flight[]) => list.map((f) => f.icao24);

describe("Explorer filters", () => {
  test("without filters the lists are the source's own", () => {
    const app = new Explorer(new SimSource());
    expect(app.filteredFlights).toBe(app.flights);
    expect(app.shownFlights).toBe(app.flights);
  });

  test("filtered-out aircraft are not drawn, and cannot be selected", () => {
    const app = new Explorer(new SimSource());
    app.setFilters(only({ operator: ["LUFTHANSA"] }));
    const shown = app.shownFlights;
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.length).toBeLessThan(app.flights.length);
    expect(shown.every((f) => f.meta?.airline === "Lufthansa")).toBe(true);
    expect(app.filteredFlights).toBe(shown);
    const hidden = app.flights.find((f) => !shown.includes(f))!;
    app.select(hidden);
    expect(app.selected).not.toBe(hidden);
    app.select(shown[0]);
    expect(app.selected).toBe(shown[0]);
  });

  test("reset shows every aircraft again", () => {
    const app = new Explorer(new SimSource());
    app.setFilters(only({ operator: ["LUFTHANSA"] }));
    app.resetFilters();
    expect(app.filters).toEqual(NO_FILTERS);
    expect(app.shownFlights).toBe(app.flights);
  });

  test("a filter hides the selected aircraft; reset brings it back", () => {
    const app = new Explorer(new SimSource());
    const f = app.flights.find((f) => f.callsign === "BA178")!;
    app.select(f);
    const reset = vi.fn();
    app.scene = { reset, orbit: { frame() {} } } as unknown as Scene;
    app.chase(true);
    app.setFilters(only({ operator: ["LUFTHANSA"] }));
    expect(app.selected).toBeUndefined();
    expect(app.drawnSelected).toBeUndefined();
    expect(app.chasing).toBe(false);
    expect(reset).toHaveBeenLastCalledWith(false, undefined, app.now);
    app.resetFilters();
    expect(app.selected).toBe(f);
  });

  test("altitude bands follow the aircraft as time passes", () => {
    const app = new Explorer(new SimSource());
    app.setFilters(only({ altitude: ["0-10000"] }));
    const low = (t: number) =>
      ids(app.flights.filter((f) => f.position(t).altitude < 10000));
    expect(ids(app.filteredFlights)).toEqual(low(app.now));
    const before = ids(app.filteredFlights);
    app.seek(app.now + 3600);
    expect(ids(app.filteredFlights)).toEqual(low(app.now));
    expect(ids(app.filteredFlights)).not.toEqual(before);
  });

  test("a link opens with its filters, and shares them", () => {
    const app = new Explorer(new SimSource());
    const filters = only({ operator: ["LUFTHANSA"] });
    const f = app.flights.find((f) => f.callsign === "LH401")!;
    app.restore({ sel: f.icao24, filters });
    expect(app.selected).toBe(f);
    expect(app.sharedView().filters).toEqual(filters);
    expect(app.shownFlights.length).toBeLessThan(app.flights.length);
  });

  test("flight mode ends when a filter hides the tracked aircraft", () => {
    const base = new SimSource();
    const source: FlightSource = {
      label: "test",
      capabilities: { seek: false, speed: false },
      flights: () => base.flights(),
      subscribe: () => () => {},
      trace: () => new Promise(() => {}),
    };
    const app = new Explorer(source);
    app.select(app.flights[0]);
    app.track(app.flights[0].icao24);
    expect(app.mode.kind).toBe("flight");
    app.setFilters(only({ operator: ["LUFTHANSA"] }));
    expect(app.mode.kind).toBe("live");
    expect(app.shownFlights.length).toBeGreaterThan(1);
  });
});

describe("filters in flight mode", () => {
  const trace = toTrace(traceJson as TraceResponse);
  const at = (altitude: number): Position => ({
    lat: 42,
    lon: -2.5,
    altitude,
    heading: 215,
    speed: 450,
  });
  const live = (icao24: string, callsign: string): Flight => ({
    icao24,
    callsign,
    meta: { model: "A320" },
    position: () => at(36000),
  });
  const tracked = live("3c6444", "DLH4AB");
  const others = [live("4ca1b2", "RYR12KP"), live("400a0b", "DLH9XY")];

  /** Flight mode with a found trace; `leave` takes the aircraft out of the feed. */
  async function tracking() {
    vi.useFakeTimers();
    vi.setSystemTime((lastTraceTime(trace) + 1000) * 1000);
    let flights: readonly Flight[] = [tracked, ...others];
    const source: FlightSource = {
      label: "test",
      capabilities: { seek: false, speed: false },
      flights: () => flights,
      subscribe: () => () => {},
      trace: () => Promise.resolve<TraceResult>({ kind: "found", trace }),
    };
    const app = new Explorer(source);
    app.select(tracked);
    app.track(tracked.icao24);
    await vi.advanceTimersByTimeAsync(0);
    app.tick(0);
    const leave = () => {
      flights = others;
      app.update();
      app.tick(0);
      expect(ids(app.shownFlights)).toEqual(["3c6444"]);
    };
    return { app, leave };
  }
  const bar = (app: InstanceType<typeof Explorer>) =>
    /<output[^>]*>(.*?)<\/output>/s
      .exec(render(FlightFilters, { props: { app } }).body)![1]
      .replace(/<[^>]*>/g, "")
      .replace(/\s+/g, " ")
      .trim();

  test("a filter hides a tracked aircraft that left the feed", async () => {
    const { app, leave } = await tracking();
    leave();
    app.setFilters(only({ callsign: ["NOBODY"] }));
    expect(app.mode.kind).toBe("live");
    expect(app.shownFlights).toEqual([]);
    expect(app.drawnSelected).toBeUndefined();
  });

  test.each([
    ["callsign", only({ callsign: ["DLH4"] }), true],
    ["type", only({ type: ["A320"] }), true],
    ["type", only({ type: ["A388"] }), false],
    // The history ends at 36,000 ft.
    ["altitude", only({ altitude: ["30000-40000"] }), true],
    ["altitude", only({ altitude: ["0-10000"] }), false],
  ])(
    "after it left the feed, its last %s still counts: %o",
    async (_, filters, passes) => {
      const { app, leave } = await tracking();
      leave();
      app.setFilters(filters);
      expect(ids(app.shownFlights).includes("3c6444")).toBe(passes);
      app.update();
      app.tick(1);
      expect(app.mode.kind).toBe(passes ? "flight" : "live");
    },
  );

  test("an aircraft that leaves the feed under a filter it passes stays", async () => {
    const { app, leave } = await tracking();
    app.setFilters(only({ callsign: ["DLH"] }));
    leave();
    expect(app.mode.kind).toBe("flight");
  });

  /** Seconds in the trace: 609.6 m (2,000 ft), and 10,668 m (35,000 ft). */
  const LOW = 1797431460;
  const HIGH = 1797432593;
  const scrub = (app: InstanceType<typeof Explorer>, at: number) => {
    app.playing = false;
    app.dispatch({ type: "scrub", at });
    app.tick(0);
  };

  test.each([
    ["altitude", only({ altitude: ["30000-40000"] })],
    ["speed", only({ speed: ["400-500"] })],
  ])(
    "in playback, the %s in the history counts, not the live one",
    async (_, filters) => {
      const { app } = await tracking();
      scrub(app, LOW);
      expect(app.shownFlights[0].position(app.now).altitude).toBeCloseTo(2000);
      app.setFilters(filters);
      app.tick(0);
      // Its history is outside the band: back to live, where it is inside.
      expect(app.mode.kind).toBe("live");
      expect(ids(app.shownFlights)).toContain("3c6444");
      expect(app.shownFlights.every((f) => !f.scrubbed)).toBe(true);
    },
  );

  test("an aircraft in the band only in its history shows there", async () => {
    const { app } = await tracking();
    scrub(app, LOW);
    app.setFilters(only({ altitude: ["0-10000"] }));
    app.tick(0);
    expect(app.mode.kind).toBe("flight");
    expect(app.selected?.icao24).toBe("3c6444");
    expect(ids(app.shownFlights)).toEqual(["3c6444"]);
    // The search finds what the map shows.
    expect(ids(app.filteredFlights)).toEqual(["3c6444"]);
  });

  test("playback out of the band ends in the same frame", async () => {
    const { app } = await tracking();
    scrub(app, HIGH);
    app.setFilters(only({ altitude: ["30000-40000"] }));
    app.tick(0);
    expect(app.mode.kind).toBe("flight");
    // The wall clock stands still: no new second starts.
    scrub(app, LOW);
    expect(app.mode.kind).toBe("live");
    expect(app.shownFlights.every((f) => !f.scrubbed)).toBe(true);
  });

  test("the bar counts the aircraft on the map", async () => {
    const { app, leave } = await tracking();
    app.setFilters(only({ operator: ["DLH"] }));
    expect(ids(app.shownFlights)).toEqual(["3c6444"]);
    expect(bar(app)).toBe("1 / 3 aircraft");
    app.untrack();
    expect(bar(app)).toBe("2 / 3 aircraft");
    app.track(tracked.icao24);
    await vi.advanceTimersByTimeAsync(0);
    app.tick(0);
    // Drawn from its history only: one more than the feed holds.
    leave();
    expect(bar(app)).toBe("1 / 3 aircraft");
  });
});

describe("filters on loaded details", () => {
  const plane: Flight = {
    icao24: "3c6444",
    callsign: "DLH4AB",
    position: () => ({ lat: 42, lon: -2.5, altitude: 36000, heading: 215 }),
  };
  /** A live app whose feed sends no route; the details cache is the real one. */
  async function opened() {
    vi.useFakeTimers();
    vi.setSystemTime(1797432600_000);
    let registration = "D-AIUA";
    const fetch = mockLiveFetch();
    const client = new ApiClient("/api/v1", async (url, init) => {
      const body = await (await fetch(url, init)).json();
      return Response.json({ ...body, reg: registration });
    });
    const cache = new AircraftDetailsCache({
      aircraft: (id) => client.aircraft(id),
    });
    const flights = [plane];
    const app = new Explorer({
      label: "test",
      capabilities: { seek: false, speed: false },
      flights: () => flights,
      subscribe: () => () => {},
      details: (id) => cache.get(id, plane.callsign),
      loadedDetails: (id) => cache.loaded(id, plane.callsign),
    });
    await app.loadDetails(plane.icao24);
    const expire = () => {
      vi.setSystemTime(Date.now() + DETAILS_TTL_MS + 1000);
      app.tick(0);
    };
    return { app, expire, rename: (reg: string) => (registration = reg) };
  }

  test.each([
    ["origin", only({ origin: ["FRA"] })],
    ["destination", only({ destination: ["MAD"] })],
  ])("an expired %s no longer matches", async (_, filters) => {
    const { app, expire } = await opened();
    app.setFilters(filters);
    expect(app.filteredFlights).toEqual([plane]);
    expire();
    expect(app.filteredFlights).toEqual([]);
    // The same as setting the filter again.
    app.setFilters({ ...filters });
    expect(app.filteredFlights).toEqual([]);
    // Opened again: the route is known again, at once.
    await app.loadDetails(plane.icao24);
    expect(app.filteredFlights).toEqual([plane]);
  });

  test("details that load again replace the old ones", async () => {
    const { app, expire, rename } = await opened();
    app.setFilters(only({ registration: ["DAIUB"] }));
    expect(app.filteredFlights).toEqual([]);
    expire();
    rename("D-AIUB");
    await app.loadDetails(plane.icao24);
    expect(app.filteredFlights).toEqual([plane]);
  });
});

/** A scene with the real orbit camera and request box, without WebGL. */
function cameraScene() {
  const deg = 180 / Math.PI;
  const camera = new PerspectiveCamera(42, 1280 / 800, 0.001, 100);
  const orbit = new OrbitCamera();
  const layout = (left: number) =>
    orbit.resize(camera, 1280, 800, {
      left,
      right: 1180,
      top: 96,
      bottom: 640,
    });
  layout(344);
  let chase = false;
  let last: Position | undefined;
  const scene = {
    orbit,
    /** The details card opens or closes: the camera is laid out again. */
    layout,
    reset(close: boolean, f: Flight | undefined, t: number) {
      if (chase && !close && last) orbit.frame([last], false);
      chase = close;
      last = f?.position(t);
    },
    viewBox(f: Flight | undefined, t: number) {
      if (chase && f) {
        last = f.position(t);
        return boxAround(last.lon, last.lat, CHASE_BOX_HALF_DEG);
      }
      const { lon, lat, range } = orbit.pose;
      const half = Math.atan(Math.tan(21 / deg) * Math.hypot(1, camera.aspect));
      return boxAround(
        lon * deg,
        lat * deg,
        visibleHalfAngle(range, half) * deg,
      );
    },
  };
  return scene;
}

describe("filters and the server", () => {
  /** The requests of 95 s with a selected aircraft; `use` runs at 35 s. */
  async function requests(
    use: (app: InstanceType<typeof Explorer>) => void,
    scene: object = {
      viewBox: () => [0, 40, 20, 60],
      reset() {},
      orbit: { frame() {} },
    },
    chase = false,
  ) {
    vi.useFakeTimers();
    vi.setSystemTime(1797432600_000);
    const seen: string[] = [];
    const mock = mockLiveFetch({ pollS: 10, script: () => 0 });
    const source = new LiveSource({
      label: "test",
      client: new ApiClient("/api/v1", (url, init) => {
        seen.push(`${Date.now()} ${url}`);
        return mock(url, init);
      }),
    });
    const app = new Explorer(source);
    app.scene = scene as Scene;
    const stop = app.connect();
    const run = async (seconds: number) => {
      for (let i = 0; i < seconds; i++) {
        app.tick(1);
        app.syncFocus();
        await vi.advanceTimersByTimeAsync(1000);
      }
    };
    await run(5);
    app.select(app.flights.find((f) => f.callsign === "DLH4AB"));
    if (chase) app.chase(true);
    await run(30);
    use(app);
    await run(60);
    stop();
    vi.useRealTimers();
    return seen;
  }

  test("requests are the same with and without filters", async () => {
    const without = await requests(() => {});
    expect(without.length).toBeGreaterThan(5);
    const filtered = await requests((app) => {
      // Hides the selected aircraft, too.
      app.setFilters(only({ category: ["cargo"], altitude: ["ground"] }));
      expect(app.selected).toBeUndefined();
      expect(app.shownFlights).toEqual([]);
    });
    expect(filtered).toEqual(without);
    const toggled = await requests((app) => {
      app.setFilters(only({ operator: ["RYR"] }));
      app.setFilters(only({ type: ["A388"], origin: ["FRA"] }));
      app.resetFilters();
      expect(app.selected?.callsign).toBe("DLH4AB");
    });
    expect(toggled).toEqual(without);
  });

  /** As `requests`, but the selected aircraft is chased for 30 s first. */
  const chased = (
    use: (
      app: InstanceType<typeof Explorer>,
      scene: ReturnType<typeof cameraScene>,
    ) => void,
  ) => {
    const scene = cameraScene();
    return requests(
      (app) => {
        expect(app.chasing).toBe(true);
        use(app, scene);
      },
      scene,
      true,
    );
  };

  test("hiding the chased aircraft asks for nothing new", async () => {
    const without = await chased(() => {});
    const hidden = await chased((app, scene) => {
      app.setFilters(only({ callsign: ["NOBODY"] }));
      expect(app.chasing).toBe(false);
      // The details card goes with the aircraft: the camera is laid out again.
      scene.layout(16);
    });
    expect(hidden).toEqual(without);
    const reset = await chased((app, scene) => {
      app.setFilters(only({ callsign: ["NOBODY"] }));
      scene.layout(16);
      app.resetFilters();
      scene.layout(344);
    });
    expect(reset).toEqual(without);
  });

  test("a camera move or another aircraft then asks for its own area", async () => {
    const without = await chased(() => {});
    const uses: ((
      app: InstanceType<typeof Explorer>,
      scene: ReturnType<typeof cameraScene>,
    ) => void)[] = [
      (_, scene) => scene.orbit.drag(5, 0),
      (_, scene) => scene.orbit.zoom(1.2),
      (_, scene) => scene.orbit.tilt(20),
      (app) =>
        app.select(
          app.flights.find((f) => f.callsign === "RYR12KP"),
          true,
        ),
    ];
    for (const use of uses) {
      const moved = await chased((app, scene) => {
        app.setFilters(only({ callsign: ["RYR"] }));
        use(app, scene);
      });
      expect(moved.length).toBeGreaterThan(without.length);
    }
  });
});

describe("filter speed", () => {
  /** 10,000 live aircraft, and the filter that each measured change ends with. */
  async function fleet() {
    const feed = new BenchFeed(1, 10);
    feed.setFleet(10_000);
    const client = new ApiClient("/api/v1", feed.fetch);
    const source = new LiveSource({ label: "test", client });
    const app = new Explorer(source);
    const result = await client.live();
    if (result.kind !== "data") throw new Error("no data");
    const now = Date.now() / 1000;
    source.onPoll({ ...result, sentS: now, receivedS: now });
    app.update();
    app.tick(0);
    app.flights[0].position(app.now);
    expect(app.flights.length).toBe(10_000);
    return app;
  }
  const busy = only({ category: ["general", "unknown"] });
  // Each on its own: a pooled median hides a change that is always slow.
  test.each([
    ["category", busy, NO_FILTERS],
    [
      "type and altitude",
      only({ type: ["A320", "B738"], altitude: ["30000-40000"] }),
      NO_FILTERS,
    ],
    [
      "speed and altitude",
      only({ speed: ["400-500"], altitude: ["20000-30000"] }),
      NO_FILTERS,
    ],
    [
      "operator, origin and callsign",
      only({ operator: ["DLH"], origin: ["FRA"], callsign: ["BEN1"] }),
      NO_FILTERS,
    ],
    ["reset", NO_FILTERS, busy],
  ])(
    "%s: a change of 10,000 live aircraft fits in one 60 Hz frame",
    async (_, to, from) => {
      const app = await fleet();
      const times: number[] = [];
      for (let round = 0; round < 15; round++) {
        app.setFilters(from);
        void app.shownFlights;
        const start = performance.now();
        app.setFilters(to);
        void app.shownFlights;
        times.push(performance.now() - start);
      }
      times.sort((a, b) => a - b);
      // The median, so that one pause of a busy machine does not count.
      expect(times[times.length >> 1]).toBeLessThan(1000 / 60);
    },
  );
});
