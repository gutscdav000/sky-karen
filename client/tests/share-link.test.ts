// Shareable links (F-19): the view state in the URL hash.
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { PerspectiveCamera } from "three";
import type { Flight, FlightSource } from "../src/data.ts";
import { SimSource, StubLiveSource } from "../src/data.ts";
import { OrbitCamera } from "../src/rendering/camera/orbit.ts";
import {
  LinkWriter,
  readView,
  writeView,
  type SharedView,
} from "../src/features/share/link.ts";

let Explorer: typeof import("../src/state/explorer.svelte.ts").Explorer;
beforeAll(async () => {
  globalThis.matchMedia ??= (() => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof matchMedia;
  ({ Explorer } = await import("../src/state/explorer.svelte.ts"));
});

describe("readView and writeView", () => {
  test("a written view reads back the same", () => {
    const view: SharedView = {
      sel: "3c6444",
      cam: { lon: -73.7781, lat: 40.6413, range: 0.0123, tilt: 35 },
      chase: true,
      flight: true,
      at: 1766500000,
    };
    expect(readView(writeView(view))).toEqual(view);
  });

  test("an empty view writes no hash", () => {
    expect(writeView({})).toBe("");
    expect(readView("")).toEqual({});
  });

  test("old #/fusion links and junk read as no state", () => {
    expect(readView("#/fusion")).toEqual({});
    expect(readView("#sel=<script>&cam=a,b,c,d&at=x&chase=2")).toEqual({});
  });

  test("the airport board keeps its airport code (F-18)", () => {
    expect(writeView({ board: "FRA" })).toBe("#board=FRA");
    expect(readView("#board=fra")).toEqual({ board: "FRA" });
    expect(readView("#board=%3Cb%3E")).toEqual({});
  });

  test("the camera wraps longitude and clamps latitude, range and tilt", () => {
    const { cam } = readView("#cam=370,95,-1,95");
    expect(cam!.lon).toBeCloseTo(10);
    expect(cam!.lat).toBe(90);
    expect(cam!.range).toBeGreaterThan(0);
    expect(cam!.tilt).toBe(70);
  });

  test("the camera is rounded, so tiny moves do not change the link", () => {
    const a = writeView({
      cam: { lon: 10.000001, lat: 20, range: 0.5, tilt: 0 },
    });
    const b = writeView({
      cam: { lon: 10.000002, lat: 20, range: 0.5000001, tilt: 0.01 },
    });
    expect(a).toBe(b);
  });
});

describe("LinkWriter", () => {
  afterEach(() => vi.useRealTimers());
  function fakeHistory() {
    let href = "https://example.test/?source=live";
    const history = {
      replaceState: vi.fn((_: unknown, __: string, url: string | URL) => {
        href = String(url);
      }),
      pushState: vi.fn(),
    };
    return { history, href: () => href };
  }

  test("many changes make one history replacement and no new entries", () => {
    vi.useFakeTimers();
    const { history, href } = fakeHistory();
    const writer = new LinkWriter(history, href, 400);
    for (let i = 0; i < 50; i++) {
      writer.update({ cam: { lon: i, lat: 0, range: 1, tilt: 0 } });
      vi.advanceTimersByTime(50);
    }
    expect(history.replaceState).not.toHaveBeenCalled();
    vi.advanceTimersByTime(400);
    expect(history.replaceState).toHaveBeenCalledTimes(1);
    expect(history.pushState).not.toHaveBeenCalled();
    expect(readView(new URL(href()).hash).cam!.lon).toBe(49);
    // The query string stays.
    expect(new URL(href()).searchParams.get("source")).toBe("live");
  });

  test("an unchanged view writes nothing", () => {
    vi.useFakeTimers();
    const { history, href } = fakeHistory();
    const writer = new LinkWriter(history, href, 400);
    const view = { sel: "abc123" };
    writer.update(view);
    vi.advanceTimersByTime(500);
    writer.update(view);
    vi.advanceTimersByTime(500);
    expect(history.replaceState).toHaveBeenCalledTimes(1);
  });

  test("link() is the current view at once, without waiting", () => {
    const { history, href } = fakeHistory();
    const writer = new LinkWriter(history, href, 400);
    writer.update({ sel: "abc123" });
    expect(readView(new URL(writer.link()).hash).sel).toBe("abc123");
  });
});

describe("OrbitCamera view", () => {
  test("setView then view gives the same camera", () => {
    const orbit = new OrbitCamera();
    orbit.resize(new PerspectiveCamera(42, 1.6, 0.001, 100), 1440, 900);
    const cam = { lon: -122.4, lat: 37.6, range: 0.01, tilt: 40 };
    orbit.setView(cam);
    const back = orbit.view;
    expect(back.lon).toBeCloseTo(cam.lon);
    expect(back.lat).toBeCloseTo(cam.lat);
    expect(back.range).toBeCloseTo(cam.range);
    expect(back.tilt).toBeCloseTo(cam.tilt);
  });
});

describe("Explorer restore", () => {
  test("selects the linked aircraft", () => {
    const app = new Explorer(new SimSource());
    const target = app.flights[3];
    app.restore({ sel: target.icao24 });
    expect(app.selected).toBe(target);
    expect(app.sharedView().sel).toBe(target.icao24);
  });

  test("waits for a live aircraft that is not in the feed yet", () => {
    const base = new StubLiveSource();
    let flights: readonly Flight[] = [];
    const source: FlightSource = {
      label: base.label,
      capabilities: base.capabilities,
      flights: () => flights,
      subscribe: () => () => {},
    };
    const app = new Explorer(source);
    const target = base.flights()[1];
    app.restore({ sel: target.icao24, chase: true });
    expect(app.selected).toBeUndefined();
    flights = base.flights();
    app.update();
    expect(app.selected?.icao24).toBe(target.icao24);
    expect(app.chasing).toBe(true);
  });

  test("a pick before the linked aircraft arrives wins", () => {
    const base = new StubLiveSource();
    let flights: readonly Flight[] = [base.flights()[0]];
    const source: FlightSource = {
      label: base.label,
      capabilities: base.capabilities,
      flights: () => flights,
      subscribe: () => () => {},
    };
    const app = new Explorer(source);
    app.restore({ sel: base.flights()[1].icao24 });
    app.select(flights[0]);
    flights = base.flights();
    app.update();
    expect(app.selected?.icao24).toBe(flights[0].icao24);
  });
});
