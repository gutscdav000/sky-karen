// F-19: the selection, the camera and the mode in the URL, for links to share.
import { beforeAll, describe, expect, test } from "vitest";
import { PerspectiveCamera } from "three";
import type { Flight, FlightSource, TraceResult } from "../src/data.ts";
import { SimSource, StubLiveSource } from "../src/data.ts";
import { toTrace } from "../src/data/live/trace.ts";
import fixture from "../../contracts/fixtures/v1/trace.json";
import type { TraceResponse } from "../src/api/types.ts";
import { OrbitCamera } from "../src/rendering/camera/orbit.ts";
import type { Scene } from "../src/rendering/scene.ts";
import {
  readShare,
  shareUrl,
  ShareLink,
  type CameraView,
} from "../src/state/share.ts";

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

const camera: CameraView = { lon: -2.5, lat: 42, range: 0.62, tilt: 30 };

describe("the share URL", () => {
  test("round-trips the selection, the mode and the camera", () => {
    const view = { sel: "3c6444", flight: true, camera };
    const url = shareUrl("https://sky.example/?source=live", view);
    const q = new URL(url).searchParams;
    expect(q.get("source")).toBe("live");
    expect(q.get("sel")).toBe("3c6444");
    expect(q.get("mode")).toBe("flight");
    expect(readShare(new URL(url).search)).toEqual(view);
  });

  test("keeps chase as the camera", () => {
    const url = shareUrl("https://sky.example/", {
      sel: "abc123",
      chase: true,
    });
    expect(new URL(url).searchParams.get("cam")).toBe("chase");
    expect(readShare(new URL(url).search)).toEqual({
      sel: "abc123",
      chase: true,
    });
  });

  test("removes what the view no longer has and keeps other parameters", () => {
    const old = shareUrl("https://sky.example/?airport=TPA", {
      sel: "abc123",
      flight: true,
      camera,
    });
    const url = new URL(shareUrl(old, {}));
    expect(url.search).toBe("?airport=TPA");
  });

  test("rounds the camera so the link stays short", () => {
    const url = shareUrl("https://sky.example/", {
      camera: {
        lon: 12.3456789,
        lat: -45.987654321,
        range: 0.123456789,
        tilt: 33.333,
      },
    });
    expect(new URL(url).searchParams.get("cam")).toBe(
      "12.34568,-45.98765,0.1235,33",
    );
  });

  test("ignores values that are not valid", () => {
    expect(readShare("?sel=zz&mode=flight&cam=1,2,3")).toEqual({});
    expect(readShare("?sel=ABC123&cam=1,200,0.5,0")).toEqual({ sel: "abc123" });
    expect(readShare("?cam=1,2,-1,0")).toEqual({});
    expect(readShare("?cam=1,2,0.5,90")).toEqual({});
    expect(readShare("?cam=NaN,2,0.5,0")).toEqual({});
  });
});

describe("ShareLink", () => {
  function target(href = "https://sky.example/?source=live") {
    const writes: string[] = [];
    return {
      writes,
      href: () => href,
      replace(url: string) {
        href = url;
        writes.push(url);
      },
    };
  }

  test("writes at most once per interval, however often it is asked", () => {
    const t = target();
    const link = new ShareLink(t, 1000);
    // Ten seconds of frames at 60 fps while the camera keeps moving.
    for (let frame = 0; frame < 600; frame++) {
      const now = frame * (1000 / 60);
      link.sync(now, () => ({
        sel: "abc123",
        camera: { ...camera, lon: frame / 10 },
      }));
    }
    expect(t.writes.length).toBeGreaterThan(0);
    expect(t.writes.length).toBeLessThanOrEqual(11);
    expect(readShare(new URL(t.href()).search).sel).toBe("abc123");
  });

  test("does not write when the view has not changed", () => {
    const t = target();
    const link = new ShareLink(t, 1000);
    for (let s = 0; s < 10; s++)
      link.sync(s * 1000, () => ({ sel: "abc123", camera }));
    expect(t.writes.length).toBe(1);
  });
});

describe("the orbit camera's view", () => {
  test("places the camera at a shared view and reads it back", () => {
    const orbit = new OrbitCamera();
    orbit.resize(new PerspectiveCamera(40, 1), 1200, 800);
    orbit.place(camera);
    const back = orbit.view();
    expect(back.lon).toBeCloseTo(camera.lon, 6);
    expect(back.lat).toBeCloseTo(camera.lat, 6);
    expect(back.range).toBeCloseTo(camera.range, 6);
    expect(back.tilt).toBeCloseTo(camera.tilt, 6);
  });
});

/** A scene that records what the Explorer asks of its camera. */
function fakeScene() {
  const placed: CameraView[] = [];
  const framedTraces: boolean[] = [];
  let pose = { lon: 0, lat: 0, range: 2, tilt: 0 };
  const scene = {
    orbit: {
      place(view: CameraView) {
        placed.push(view);
        pose = { ...view };
      },
      view: () => pose,
      frame() {},
      focus() {},
    },
    reset() {},
    setTrace() {},
    frameTrace(animate: boolean) {
      framedTraces.push(animate);
    },
    viewBox: () => null,
  };
  return { scene: scene as unknown as Scene, placed, framedTraces };
}

describe("Explorer and a shared link", () => {
  test("restores the selected aircraft and the camera", () => {
    const app = new Explorer(new SimSource());
    const { scene, placed } = fakeScene();
    app.scene = scene;
    const target = app.flights[3];
    app.restore({ sel: target.icao24, camera });
    expect(app.selected).toBe(target);
    expect(placed).toEqual([camera]);
    expect(app.shareView()).toEqual({ sel: target.icao24, camera });
  });

  test("restores chase", () => {
    const app = new Explorer(new SimSource());
    app.scene = fakeScene().scene;
    const target = app.flights[2];
    app.restore({ sel: target.icao24, chase: true });
    expect(app.selected).toBe(target);
    expect(app.chasing).toBe(true);
    expect(app.shareView()).toEqual({ sel: target.icao24, chase: true });
  });

  test("waits for the aircraft in the live feed, then enters flight mode", async () => {
    const trace = toTrace(fixture as TraceResponse);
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
    const base = new StubLiveSource();
    let flights: readonly Flight[] = [];
    const pending: ((r: TraceResult) => void)[] = [];
    const source: FlightSource = {
      label: base.label,
      capabilities: base.capabilities,
      flights: () => flights,
      subscribe: () => () => {},
      trace: () => new Promise<TraceResult>((answer) => pending.push(answer)),
    };
    const app = new Explorer(source);
    const { scene, placed, framedTraces } = fakeScene();
    app.scene = scene;
    app.restore({ sel: "3c6444", flight: true, camera });
    // The camera does not wait for the feed.
    expect(placed).toEqual([camera]);
    expect(app.selected).toBeUndefined();
    // The source is asked for the shared aircraft before it is found.
    expect(app.shareView().sel).toBe("3c6444");
    flights = [...base.flights(), tracked];
    app.update();
    expect(app.selected).toBe(tracked);
    expect(app.mode).toMatchObject({ kind: "flight", icao24: "3c6444" });
    pending[0]({ kind: "found", trace });
    await new Promise((settled) => setTimeout(settled, 0));
    // The shared camera stays: the loaded trace is not framed over it.
    expect(framedTraces).toEqual([]);
    expect(app.shareView()).toEqual({ sel: "3c6444", flight: true, camera });
  });

  test("a selection made before the shared aircraft arrives wins", () => {
    let flights: readonly Flight[] = [];
    const base = new StubLiveSource();
    const source: FlightSource = {
      label: base.label,
      capabilities: base.capabilities,
      flights: () => flights,
      subscribe: () => () => {},
    };
    const app = new Explorer(source);
    app.scene = fakeScene().scene;
    app.restore({ sel: "3c6444" });
    flights = base.flights();
    app.update();
    const chosen = flights[0];
    app.select(chosen, true);
    flights = [...flights, { ...chosen, icao24: "3c6444" }];
    app.update();
    expect(app.selected).toBe(chosen);
  });
});
