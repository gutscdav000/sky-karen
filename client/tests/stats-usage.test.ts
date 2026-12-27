// F-24: the dashboard in the app. It adds one small request per feed update
// while it shows the global statistics, and changes no other request. Its
// rows open the map.
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { ApiClient } from "../src/api/client.ts";
import type { LiveResponse } from "../src/api/types.ts";
import { SimSource } from "../src/data.ts";
import { LiveSource } from "../src/data/live/source.ts";
import type { BBox } from "../src/domain/source.ts";
import { NO_FILTERS } from "../src/features/flight-filter/filter.ts";
import type { Scene } from "../src/rendering/scene.ts";
import fullJson from "../../contracts/fixtures/v1/live-full.json";
import statsJson from "../../contracts/fixtures/v1/stats.json";

const full = fullJson as LiveResponse;
const START = full.server_time;

let Explorer: typeof import("../src/state/explorer.svelte.ts").Explorer;
let Dashboard: typeof import("../src/features/stats/dashboard.svelte.ts").Dashboard;
beforeAll(async () => {
  globalThis.matchMedia ??= (() => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof matchMedia;
  ({ Explorer } = await import("../src/state/explorer.svelte.ts"));
  ({ Dashboard } = await import("../src/features/stats/dashboard.svelte.ts"));
});
afterEach(() => vi.restoreAllMocks());

const settle = () => new Promise((r) => setTimeout(r, 0));

/** An app on a fake clock, with the requests it sent. */
function setup() {
  let nowS = START;
  const sent: { url: string; at: number }[] = [];
  const pending = new Map<number, { at: number; fn: () => void }>();
  let next = 0;
  vi.spyOn(Date, "now").mockImplementation(() => nowS * 1000);
  const net = {
    statsDown: false,
    /** The epoch of every answer from now on; undefined: it follows the time. */
    epoch: undefined as number | undefined,
    status: "ok" as LiveResponse["status"],
    /** An aircraft that the deltas leave out: it has no new report. */
    silent: "",
  };
  const source = new LiveSource({
    label: "test",
    client: new ApiClient("/api/v1", async (url) => {
      sent.push({ url, at: nowS });
      const epoch = net.epoch ?? full.epoch + Math.round(nowS - START);
      const { status } = net;
      if (url.endsWith("/stats"))
        return net.statsDown
          ? new Response("{}", { status: 503 })
          : new Response(
              JSON.stringify({
                ...statsJson,
                epoch,
                status,
                server_time: nowS,
                snapshot_time: nowS - 2,
              }),
              { status: 200, headers: { ETag: `"${epoch}-${status}"` } },
            );
      if (url.includes("/aircraft/"))
        return new Response("{}", { status: 404 });
      const since = url.includes("since=");
      const upd = {
        ...full.upd,
        t: full.upd.t.map(() => Math.floor(nowS) - 8),
      };
      const silent = since ? upd.id.indexOf(net.silent) : -1;
      if (silent >= 0)
        for (const [key, column] of Object.entries(upd))
          Object.assign(upd, {
            [key]: [...column].filter((_, i) => i !== silent),
          });
      return new Response(
        JSON.stringify({
          ...full,
          epoch,
          full: !since,
          status,
          server_time: nowS,
          upd,
          meta: since ? {} : full.meta,
        } satisfies LiveResponse),
        { status: 200 },
      );
    }),
    now: () => nowS,
    timer: {
      set: (fn, ms) => {
        pending.set(++next, { at: nowS + ms / 1000, fn });
        return next;
      },
      clear: (h) => void pending.delete(h as number),
    },
  });
  const app = new Explorer(source);
  const view = { lon: 9, lat: 50, range: 0.3, tilt: 30 };
  const orbit = {
    view,
    moves: 0,
    frame: vi.fn(),
    setView: vi.fn(),
    overview: vi.fn(),
  };
  const scene = {
    box: [5, 47, 12, 53] as BBox | null,
    viewBox: () => scene.box,
    orbit,
    reset: vi.fn(),
  };
  app.scene = scene as unknown as Scene;
  const off = app.connect();
  const dashboard = new Dashboard(app);
  async function frames(seconds: number) {
    for (let i = 0; i < seconds * 5; i++) {
      nowS += 0.2;
      const t = app.tick(0.2);
      for (const f of app.shownFlights) f.position(t);
      app.syncFocus();
      dashboard.sync();
      await settle();
      for (;;) {
        const due = [...pending].find(([, p]) => p.at <= nowS);
        if (!due) break;
        pending.delete(due[0]);
        due[1].fn();
        await settle();
      }
    }
  }
  const count = (path: string) =>
    sent.filter((s) => s.url.includes(path)).length;
  return { app, dashboard, frames, sent, count, scene, net, off };
}

async function session(feature: boolean) {
  const s = setup();
  const use = (step: () => void) => {
    if (feature) step();
  };
  await settle();
  await s.frames(5);
  use(() => s.dashboard.show());
  await s.frames(40);
  const shown = s.dashboard.global;
  use(() => s.dashboard.choose("region"));
  await s.frames(40);
  const region = s.dashboard.region;
  use(() => s.dashboard.choose("global"));
  await s.frames(5);
  use(() => s.dashboard.close());
  await s.frames(40);
  s.off();
  return { ...s, shown, region };
}

describe("requests", () => {
  test("the dashboard changes no live request", async () => {
    const without = await session(false);
    vi.restoreAllMocks();
    const withIt = await session(true);
    expect(without.count("/live")).toBeGreaterThan(5);
    // It was in use, in both scopes.
    expect(withIt.shown?.aircraft.total).toBe(6);
    expect(withIt.region?.aircraft.total).toBe(3);
    const others = withIt.sent.filter((s) => !s.url.endsWith("/stats"));
    expect(others).toEqual(without.sent);
  }, 30_000);

  test("it asks once per feed update, only while it shows the globe", async () => {
    const s = setup();
    await settle();
    await s.frames(5);
    expect(s.count("/stats")).toBe(0);
    s.dashboard.show();
    await s.frames(1);
    expect(s.count("/stats")).toBe(1);
    let polls = s.count("/live");
    await s.frames(40);
    const updates = s.count("/live") - polls;
    expect(updates).toBeGreaterThan(0);
    expect(s.count("/stats")).toBe(1 + updates);
    s.dashboard.choose("region");
    await s.frames(40);
    s.dashboard.close();
    await s.frames(40);
    expect(s.count("/stats")).toBe(1 + updates);
    s.off();
  }, 30_000);

  test("a new health status at the same epoch reaches the global view", async () => {
    const s = setup();
    await settle();
    await s.frames(35);
    s.dashboard.show();
    await s.frames(1);
    expect(s.dashboard.global!.status).toBe("ok");
    s.net.epoch = s.app.source.lastUpdate!()!.epoch;
    s.net.status = "stale";
    await s.frames(40);
    expect(s.app.feed!.status).toBe("stale");
    expect(s.dashboard.global!.status).toBe("stale");
    s.off();
  }, 30_000);

  test("a failure keeps the last statistics and says so", async () => {
    const s = setup();
    await settle();
    await s.frames(2);
    s.net.statsDown = true;
    s.dashboard.show();
    await s.frames(1);
    expect(s.dashboard.global).toBeUndefined();
    expect(s.dashboard.problem).toMatch(/not available/i);
    s.net.statsDown = false;
    await s.frames(40);
    expect(s.dashboard.problem).toBeUndefined();
    const last = s.dashboard.global!;
    s.net.statsDown = true;
    await s.frames(40);
    expect(s.dashboard.global!.aircraft).toEqual(last.aircraft);
    expect(s.dashboard.problem).toMatch(/not available/i);
    s.off();
  }, 30_000);
});

describe("region", () => {
  test("counts the aircraft in view, not the others that are loaded", async () => {
    const s = setup();
    await settle();
    await s.frames(35);
    s.scene.box = [8.5, 50, 8.6, 50.05]; // one of the two at Frankfurt
    s.dashboard.show();
    s.dashboard.choose("region");
    await vi.waitFor(() => expect(s.dashboard.region).toBeDefined());
    const seen = s.app.flights.filter((f) => {
      const p = f.position(s.app.now);
      return p.lon >= 8.5 && p.lon <= 8.6 && p.lat >= 50 && p.lat <= 50.05;
    });
    expect(seen.length).toBeLessThan(3);
    expect(s.dashboard.region!.aircraft.total).toBe(seen.length);
    expect(s.dashboard.region!.box).toEqual(s.scene.box);
    expect(s.dashboard.region!.partial).toBe(false);
    // Looking further than the loaded area is disclosed.
    s.scene.box = null;
    s.dashboard.choose("region");
    await vi.waitFor(() => expect(s.dashboard.region!.box).toBeNull());
    expect(s.dashboard.region!.partial).toBe(true);
    s.off();
  });

  test("a new area at the same epoch is counted", async () => {
    const s = setup();
    await settle();
    await s.frames(35);
    s.net.epoch = s.app.source.lastUpdate!()!.epoch;
    // The view moves, and the answer for its area is not there yet.
    s.scene.box = [20, 47, 27, 53];
    s.app.syncFocus();
    s.dashboard.show();
    s.dashboard.choose("region");
    await vi.waitFor(() => expect(s.dashboard.region).toBeDefined());
    expect(s.dashboard.region!.partial).toBe(true);
    await s.frames(5);
    expect(s.app.source.lastUpdate!()!.epoch).toBe(s.net.epoch);
    await vi.waitFor(() => expect(s.dashboard.region!.partial).toBe(false));
    s.off();
  });

  test("an aircraft that the map fades as stale is only counted as stale", async () => {
    const s = setup();
    await settle();
    await s.frames(35);
    s.dashboard.show();
    s.dashboard.choose("region");
    await vi.waitFor(() => expect(s.dashboard.region?.aircraft.total).toBe(3));
    expect(s.dashboard.region!.highest[0].icao24).toBe("3c6444");
    s.net.silent = "3c6444";
    const silent = () => s.app.source.drawn!().telemetry("3c6444");
    for (let i = 0; i < 150 && silent().motion !== "stale"; i++)
      await s.frames(1);
    // The feed never flagged it: the map alone knows that its report is old.
    expect(silent()).toMatchObject({ motion: "stale", stale: false });
    s.dashboard.choose("region");
    await vi.waitFor(() =>
      expect(s.dashboard.region!.aircraft).toMatchObject({
        total: 2,
        stale: 1,
      }),
    );
    for (const list of [
      s.dashboard.region!.highest,
      s.dashboard.region!.fastest,
    ])
      expect(list.map((a) => a.icao24)).toEqual(["4ca1b2"]);
    s.off();
  }, 30_000);

  test("before the first data it shows no zeros", async () => {
    const s = setup();
    s.dashboard.show();
    s.dashboard.choose("region");
    await new Promise((r) => setTimeout(r, 200));
    // The first answer has arrived by now, but nothing followed it yet.
    expect(s.dashboard.region).toBeUndefined();
    s.dashboard.sync();
    await vi.waitFor(() => expect(s.dashboard.region?.aircraft.total).toBe(3));
    s.off();
  });

  test("the simulation has no global statistics", async () => {
    const app = new Explorer(new SimSource());
    const dashboard = new Dashboard(app);
    dashboard.show();
    expect(dashboard.hasGlobal).toBe(false);
    expect(dashboard.scope).toBe("region");
    await vi.waitFor(() => expect(dashboard.region).toBeDefined());
    expect(dashboard.region!.aircraft.total).toBe(app.flights.length);
    expect(dashboard.region!.partial).toBe(false);
  });
});

describe("navigation", () => {
  test("a loaded aircraft is selected, also one that a filter hides", async () => {
    const s = setup();
    await settle();
    await s.frames(35);
    s.dashboard.show();
    s.app.setFilters({ ...NO_FILTERS, operator: ["RYR"] });
    s.dashboard.openAircraft({ icao24: "3c6444", lat: 50, lon: 8.5 });
    expect(s.dashboard.open).toBe(false);
    expect(s.app.selected?.icao24).toBe("3c6444");
    expect(s.app.filters).toBe(NO_FILTERS);
    s.off();
  });

  test("one that is not loaded is asked for, with the camera there", async () => {
    const s = setup();
    await settle();
    await s.frames(35);
    s.dashboard.show();
    s.dashboard.openAircraft({ icao24: "ae1234", lat: 39.1, lon: -98.5 });
    expect(s.scene.orbit.setView).toHaveBeenCalledWith(
      expect.objectContaining({ lat: 39.1, lon: -98.5 }),
    );
    await s.frames(1);
    expect(s.sent.at(-1)!.url).toContain("sel=ae1234");
    s.off();
  });

  test("a group opens the map with only its own filter", async () => {
    const s = setup();
    await settle();
    await s.frames(35);
    s.app.setFilters({ ...NO_FILTERS, operator: ["RYR"] });
    s.dashboard.show();
    s.dashboard.openGroup({ category: ["passenger"] });
    expect(s.dashboard.open).toBe(false);
    expect(s.app.filters).toEqual({ ...NO_FILTERS, category: ["passenger"] });
    // The numbers were global: the map shows the globe.
    expect(s.scene.orbit.overview).toHaveBeenCalledTimes(1);
    s.dashboard.show();
    s.dashboard.choose("region");
    s.dashboard.openGroup({ altitude: ["ground"] });
    expect(s.scene.orbit.overview).toHaveBeenCalledTimes(1);
    expect(s.app.shownFlights.map((f) => f.icao24)).toEqual(["a1b2c3"]);
    s.off();
  });
});
