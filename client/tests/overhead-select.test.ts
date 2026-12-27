// Selecting a row of "What just flew over me?" flies the camera to the
// aircraft: the real camera and state, fixed aircraft and a fake clock.
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { PerspectiveCamera } from "three";
import type { AirPoint, Flight, Position } from "../src/domain/flight.ts";
import type { FlightSource } from "../src/domain/source.ts";
import { airPoint, OrbitCamera } from "../src/rendering/camera/orbit.ts";
import { readView, writeView } from "../src/features/share/link.ts";
import type { Scene } from "../src/rendering/scene.ts";

let Explorer: typeof import("../src/state/explorer.svelte.ts").Explorer;
let Overhead: typeof import("../src/features/overhead/overhead.svelte.ts").Overhead;
let reducedMotion = false;
beforeAll(async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("reduced-motion") && reducedMotion,
    addEventListener() {},
    removeEventListener() {},
  }));
  ({ Explorer } = await import("../src/state/explorer.svelte.ts"));
  ({ Overhead } = await import("../src/features/overhead/overhead.svelte.ts"));
});
beforeEach(() => {
  reducedMotion = false;
  vi.useFakeTimers({ toFake: ["performance", "Date"] });
});
afterEach(() => vi.useRealTimers());

/** The camera target must match the aircraft this closely: about 10 m. */
const TOLERANCE_DEG = 1e-4;
const EARTH_RADIUS_MI = 3958.8;
const TRANSITION_MS = 850;
const FAR = { lon: 151.2, lat: -33.9, range: 2, tilt: 30 };
const DLH = { lon: 8.43, lat: 50.12 };
const RYR = { lon: 8.9, lat: 49.95 };

const DESKTOP = {
  size: [1440, 900],
  bounds: { left: 344, right: 1346, top: 96, bottom: 736 },
} as const;
const PHONE = {
  size: [390, 844],
  bounds: { left: 12, right: 378, top: 150, bottom: 640 },
} as const;
/** The same phone with its details sheet open. */
const PHONE_SHEET = {
  size: [390, 844],
  bounds: { left: 12, right: 378, top: 150, bottom: 330 },
} as const;
type Layout = typeof DESKTOP | typeof PHONE | typeof PHONE_SHEET;

function setup(layout: Layout = DESKTOP) {
  const at: Record<string, Partial<Position>> = {
    "3c6444": { ...DLH },
    "4ca1b2": { ...RYR },
  };
  const position = (id: string): Position => ({
    lon: 0,
    lat: 0,
    altitude: 30000,
    heading: 90,
    ...at[id],
  });
  const flights: Flight[] = Object.keys(at).map((icao24) => ({
    icao24,
    callsign: icao24.toUpperCase(),
    // Ahead of what is on screen: the camera must use the drawn position.
    position: () => ({ ...position(icao24), lon: 60 }),
  }));
  const source: FlightSource = {
    label: "test",
    capabilities: { seek: false, speed: false },
    flights: () => flights,
    drawn: () => ({
      atS: undefined,
      behindS: 0,
      held: false,
      position,
      telemetry: () => ({ altitude: 30000 }),
    }),
    subscribe: () => () => {},
  };
  const app = new Explorer(source);
  app.compact = app.collapsed = layout !== DESKTOP;
  const camera = new PerspectiveCamera(
    42,
    layout.size[0] / layout.size[1],
    0.001,
    100,
  );
  const orbit = new OrbitCamera();
  let shown: Layout = layout;
  const lay = (next: Layout) => {
    shown = next;
    orbit.resize(camera, next.size[0], next.size[1], next.bounds);
  };
  lay(layout);
  const reset = vi.fn();
  app.scene = { orbit, reset, layoutCamera() {} } as unknown as Scene;
  orbit.setView(FAR);
  const overhead = new Overhead(app);
  overhead.locate({ lat: 50.05, lon: 8.6, accuracyM: 20 });
  overhead.toggle();
  return {
    app,
    camera,
    orbit,
    overhead,
    at,
    lay,
    /** One frame, `ms` later. */
    frame(ms: number) {
      vi.advanceTimersByTime(ms);
      orbit.apply(camera);
      return orbit.pose;
    },
    /** Where the globe draws a point, in CSS pixels, after `frame`. */
    project(point: AirPoint) {
      camera.updateMatrixWorld();
      const v = airPoint(point, orbit.heightScale).project(camera);
      const [w, h] = shown.size;
      return {
        x: ((1 + v.x) * w) / 2,
        y: ((1 - v.y) * h) / 2,
        inFront: Math.abs(v.z) < 1,
      };
    },
    /** Miles over the ground across the shorter side of the uncovered map. */
    milesAcross() {
      const { size, bounds } = shown;
      const focal = size[1] / (2 * Math.tan((21 * Math.PI) / 180));
      const pixels = Math.min(
        bounds.right - bounds.left,
        bounds.bottom - bounds.top,
      );
      return (pixels / focal) * orbit.pose.range * EARTH_RADIUS_MI;
    },
  };
}
type Setup = ReturnType<typeof setup>;

function expectCenteredOn(s: Setup, p: { lon: number; lat: number }) {
  const { lon, lat, tilt } = s.orbit.view;
  expect(Math.abs(lon - p.lon)).toBeLessThan(TOLERANCE_DEG);
  expect(Math.abs(lat - p.lat)).toBeLessThan(TOLERANCE_DEG);
  expect(tilt).toBe(0);
  expect(s.milesAcross()).toBeGreaterThanOrEqual(100);
  expect(s.milesAcross()).toBeLessThanOrEqual(200);
}

test.each([
  ["desktop", DESKTOP],
  ["phone", PHONE],
] as const)(
  "%s: a selected row flies the camera to the aircraft at regional zoom",
  (name, layout) => {
    const s = setup(layout);
    expect(s.overhead.view?.candidates.map((c) => c.icao24)).toContain(
      "3c6444",
    );
    s.overhead.select("3c6444");
    expect(s.app.selected?.icao24).toBe("3c6444");
    expect(s.overhead.open).toBe(name === "desktop");
    // On the way there, not there at once.
    const midway = { ...s.frame(TRANSITION_MS / 2) };
    expect(midway.range).toBeLessThan(FAR.range);
    expect(s.milesAcross()).toBeGreaterThan(200);
    s.frame(TRANSITION_MS / 2);
    expectCenteredOn(s, DLH);
    // Complete: later frames leave the camera alone.
    const done = { ...s.orbit.pose };
    expect(s.frame(5000)).toEqual(done);
  },
);

test("with reduced motion the camera is there at once", () => {
  reducedMotion = true;
  const s = setup();
  s.overhead.select("3c6444");
  s.frame(0);
  expectCenteredOn(s, DLH);
});

test("a second row flies on to the second aircraft, also during the first flight", () => {
  const s = setup();
  s.overhead.select("3c6444");
  s.frame(300);
  s.overhead.select("4ca1b2");
  expect(s.app.selected?.icao24).toBe("4ca1b2");
  s.frame(TRANSITION_MS);
  expectCenteredOn(s, RYR);
  s.overhead.select("3c6444");
  s.frame(TRANSITION_MS);
  expectCenteredOn(s, DLH);
});

test("a feed update does not recenter, and the user can pan and zoom", () => {
  const s = setup();
  s.overhead.select("3c6444");
  s.frame(TRANSITION_MS);
  s.at["3c6444"] = { lon: 9, lat: 50.5 };
  s.app.update();
  s.frame(1000);
  expectCenteredOn(s, DLH);
  s.orbit.drag(120, 40);
  const panned = { ...s.orbit.pose };
  expect(Math.abs(s.orbit.view.lon - DLH.lon)).toBeGreaterThan(0.1);
  s.app.update();
  expect(s.frame(1000)).toEqual(panned);
  s.orbit.zoom(2);
  const { range } = s.orbit.pose;
  expect(range).toBeCloseTo(panned.range / 2, 10);
  // A new layout keeps a view the user chose.
  s.lay(DESKTOP);
  expect(s.frame(1000).range).toBe(range);
});

test.each([83, -84.9, 85.1, 88, -89.95, 90])(
  "near a pole (%d°), a shared link and a pan keep the latitude of the aircraft",
  (lat) => {
    const s = setup();
    s.at["3c6444"] = { lon: 10, lat };
    s.overhead.select("3c6444");
    s.frame(TRANSITION_MS);
    expectCenteredOn(s, { lon: 10, lat });
    const { cam } = readView(writeView(s.app.sharedView()));
    s.orbit.drag(1, 0);
    expect(Math.abs(s.orbit.view.lat - lat)).toBeLessThan(TOLERANCE_DEG);
    s.orbit.setView(cam!);
    expectCenteredOn(s, { lon: 10, lat });
  },
);

test.each([
  ["desktop", DESKTOP, 88],
  ["phone", PHONE, 88],
  // On the map, but the screen reaches past its edge: the map cannot center it.
  ["desktop", DESKTOP, 84],
  ["phone", PHONE, -84],
] as const)(
  "%s: where the vector map ends on screen, the globe shows the aircraft at the center",
  (_name, layout, lat) => {
    const s = setup(layout);
    s.at["3c6444"] = { lon: 10, lat };
    s.overhead.select("3c6444");
    s.frame(TRANSITION_MS);
    expect(s.orbit.local).toBe(false);
    // Only a target that the map can center at some zoom loads the map.
    expect(s.orbit.prepareMap).toBe(Math.abs(lat) < 85);
    // No map to wait for: the globe is drawn at the regional zoom.
    s.orbit.apply(s.camera, performance.now(), true);
    expect(s.camera.position.length() - 1).toBeCloseTo(s.orbit.pose.range, 8);
    // Also a high aircraft is in front of the camera, at the free center.
    const { bounds } = layout;
    const at = s.project({ lon: 10, lat, altitude: 45000 });
    expect(at.inFront).toBe(true);
    expect(at.x).toBeCloseTo((bounds.left + bounds.right) / 2, 3);
    expect(at.y).toBeCloseTo((bounds.top + bounds.bottom) / 2, 3);
  },
);

test("beyond the edge of the vector map, the ground follows a pan and a zoom keeps the target", () => {
  const s = setup();
  s.at["3c6444"] = { lon: 10, lat: 88 };
  s.overhead.select("3c6444");
  s.frame(TRANSITION_MS);
  const ground = { lon: 10, lat: 88, altitude: 0 };
  const before = s.project(ground);
  s.orbit.drag(30, 20);
  s.frame(0);
  const after = s.project(ground);
  expect(Math.abs(after.x - before.x - 30)).toBeLessThan(3);
  expect(Math.abs(after.y - before.y - 20)).toBeLessThan(3);
  s.orbit.drag(-30, -20);
  const { lat } = s.orbit.view;
  s.orbit.zoom(1.2);
  expect(s.orbit.view.lat).toBeCloseTo(lat, 6);
  // The globe has no street detail: the zoom ends above the aircraft.
  s.orbit.zoom(1e6);
  s.frame(0);
  expect(
    s.project({ lon: s.orbit.view.lon, lat, altitude: 45000 }).inFront,
  ).toBe(true);
});

test("a street-level view stays on the vector map; a regional one can pan past its edge and back", () => {
  const s = setup();
  s.orbit.setView({ lon: 10, lat: 84, range: 0.0005, tilt: 0 });
  expect(s.orbit.local).toBe(true);
  s.orbit.drag(0, 1e5);
  expect(s.orbit.view.lat).toBeGreaterThan(84.1);
  expect(s.orbit.view.lat).toBeLessThan(85);
  expect(s.orbit.local).toBe(true);
  s.orbit.setView({ lon: 10, lat: 82.9, range: 0.08, tilt: 0 });
  expect(s.orbit.local).toBe(true);
  s.orbit.drag(0, 100);
  expect(s.orbit.view.lat).toBeGreaterThan(83.2);
  expect(s.orbit.local).toBe(false);
  s.orbit.drag(0, -100);
  expect(s.orbit.view.lat).toBeCloseTo(82.9, 8);
  expect(s.orbit.local).toBe(true);
});

// Near the edge of the vector map, the layout decides whether the map can still
// center the aircraft: at 84.5° N it can with the sheet folded, not with it open.
test.each([
  [84.5, 0.0005],
  [84.5, 0.02],
  [84.3, 0.0005],
  [84.1, 0.0005],
])(
  "at %d° and range %d, a phone sheet that opens keeps the aircraft in view",
  (lat, range) => {
    const s = setup(PHONE);
    s.at["3c6444"] = { lon: 10, lat };
    s.overhead.select("3c6444");
    s.frame(TRANSITION_MS);
    s.orbit.zoom(s.orbit.pose.range / range);
    for (const layout of [PHONE, PHONE_SHEET, PHONE]) {
      s.lay(layout);
      s.frame(0);
      if (s.orbit.local) {
        // The scene shows the map only while it also prepares it.
        expect(s.orbit.prepareMap).toBe(true);
      } else {
        const at = s.project({ lon: 10, lat, altitude: 45000 });
        expect(at.inFront).toBe(true);
      }
      // A sideways pan does not move the view south.
      s.orbit.drag(1, 0);
      expect(Math.abs(s.orbit.view.lat - lat)).toBeLessThan(TOLERANCE_DEG);
      s.orbit.drag(-1, 0);
      // Nor does a zoom in move the camera out.
      const before = s.orbit.pose.range;
      s.orbit.zoom(1.2);
      expect(s.orbit.pose.range).toBeLessThanOrEqual(before);
    }
  },
);

test("a pan during the flight stops it", () => {
  const s = setup();
  s.overhead.select("3c6444");
  s.frame(400);
  s.orbit.drag(10, 0);
  const panned = { ...s.orbit.pose };
  expect(s.frame(2000)).toEqual(panned);
});

test.each([
  ["not a number", { lat: NaN, lon: NaN }],
  ["infinite", { lat: 50, lon: Infinity }],
  ["out of range", { lat: 95, lon: 8 }],
  ["not drawn", { lat: 0, lon: 0, opacity: 0 }],
])(
  "a position that is %s selects without moving the camera",
  (_name, position) => {
    const s = setup();
    const before = { ...s.frame(0) };
    const { moves } = s.orbit;
    // The row was listed; the position went before the click.
    s.at["3c6444"] = position;
    s.overhead.select("3c6444");
    expect(s.app.selected?.icao24).toBe("3c6444");
    expect(s.frame(TRANSITION_MS)).toEqual(before);
    expect(s.orbit.moves).toBe(moves);
  },
);

test("an aircraft that left the feed neither selects nor moves the camera", () => {
  const s = setup();
  const before = { ...s.frame(0) };
  s.overhead.select("ffffff");
  expect(s.frame(TRANSITION_MS)).toEqual(before);
});

test("a phone sheet that folds during the flight keeps the target and the scale", () => {
  const s = setup(PHONE_SHEET);
  s.app.collapsed = false;
  s.overhead.select("3c6444");
  expect(s.app.collapsed).toBe(true);
  s.frame(100);
  s.lay(PHONE);
  s.frame(100);
  expect(s.milesAcross()).toBeGreaterThan(200); // still flying
  s.frame(TRANSITION_MS);
  expectCenteredOn(s, DLH);
});

test("in chase, the chase moves to the aircraft and stays on", () => {
  const s = setup();
  s.app.select(s.app.flights[1], true);
  s.app.chase(true);
  s.overhead.select("3c6444");
  expect(s.app.chasing).toBe(true);
  expect(s.app.selected?.icao24).toBe("3c6444");
});
