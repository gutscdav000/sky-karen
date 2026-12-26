// Filters in the Explorer (F-23): what is drawn, picked and found, the
// selection, the requests to the server, and the time one change takes.
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { ApiClient } from "../src/api/client.ts";
import { BenchFeed } from "../src/bench/feed.ts";
import { SimSource, type Flight, type FlightSource } from "../src/data.ts";
import { LiveSource } from "../src/data/live/source.ts";
import { mockLiveFetch } from "../src/data/live/mock.ts";
import {
  NO_FILTERS,
  type Filters,
} from "../src/features/flight-filter/filter.ts";
import type { Scene } from "../src/rendering/scene.ts";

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

describe("filters and the server", () => {
  /** The requests of 95 s with a selected aircraft; `use` runs at 35 s. */
  async function requests(use: (app: InstanceType<typeof Explorer>) => void) {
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
    app.scene = {
      viewBox: () => [0, 40, 20, 60],
      reset() {},
      orbit: { frame() {} },
    } as unknown as Scene;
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
});

describe("filter speed", () => {
  test("a change of 10,000 live aircraft fits in one 60 Hz frame", async () => {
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
    const changes = [
      only({ category: ["general", "unknown"] }),
      only({ type: ["A320", "B738"], altitude: ["30000-40000"] }),
      only({ speed: ["400-500"], altitude: ["20000-30000"] }),
      only({ operator: ["DLH"], origin: ["FRA"], callsign: ["BEN1"] }),
      NO_FILTERS,
    ];
    const times: number[] = [];
    for (let round = 0; round < 8; round++)
      for (const filters of changes) {
        const start = performance.now();
        app.setFilters(filters);
        void app.shownFlights;
        times.push(performance.now() - start);
      }
    times.sort((a, b) => a - b);
    // The median, so that one pause of a busy machine does not count.
    expect(times[times.length >> 1]).toBeLessThan(1000 / 60);
  });
});
