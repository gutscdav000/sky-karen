// Chase view: the drawn aircraft, its history line and the basemap agree.
//
// Tolerance: 1 m, horizontally and in altitude. At the closest chase zoom the
// camera is about 450 m from an aircraft near the ground, so one CSS pixel is
// about 0.4 m there (and about 7 m at cruise); the history line is 3 px wide.
// An error under 1 m is at most 2 to 3 px at the closest zoom, inside the
// line, and cannot be seen.
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { EARTH_RADIUS_M, METRES_PER_FOOT } from "../src/domain/earth.ts";
import type {
  Flight,
  FlightSource,
  Trace,
  TraceLeg,
  TraceResult,
} from "../src/data.ts";
import { StubLiveSource } from "../src/data.ts";
import { sampleTrace } from "../src/features/playback/scrub.ts";
import {
  DEFAULT_MOTION_CONFIG,
  angularDistance,
  fromLatLon,
  toLatLon,
  type Vec3,
} from "../src/motion/index.ts";
import { add, normalize, scale, velocity } from "../src/motion/geo.ts";
import {
  aimChase,
  aimLocal,
  CHASE_FOV_DEG,
  type CameraMap,
  type ChaseView,
} from "../src/rendering/basemap/chase-camera.ts";
import { ChasePoser } from "../src/rendering/camera/chase-pose.ts";
import { airPoint } from "../src/rendering/camera/orbit.ts";
import { tracePaths, type PathPoint } from "../src/rendering/trace/path.ts";

/** Metres: see the note at the top. */
const TOLERANCE_M = 1;
const R = EARTH_RADIUS_M;
const FPS = 60;
const DAMPING = {
  chasePosS: DEFAULT_MOTION_CONFIG.chasePosS,
  chaseAltS: DEFAULT_MOTION_CONFIG.chaseAltS,
  chaseHeadingS: DEFAULT_MOTION_CONFIG.chaseHeadingS,
};

const metres = (
  a: { lat: number; lon: number },
  b: { lat: number; lon: number },
) => angularDistance(fromLatLon(a.lat, a.lon), fromLatLon(b.lat, b.lon)) * R;

/** The point d metres from p along the great circle that leaves p on `track`. */
function destination(p: Vec3, track: number, d: number): Vec3 {
  const along = normalize(velocity(p, 1, track));
  return add(scale(p, Math.cos(d / R)), scale(along, Math.sin(d / R)));
}

const T0 = 1_797_400_000;
/** Seconds of history in each simulated trace. */
const SPAN = 1200;
const ICAO = "3c6444";

/** A straight flight from Frankfurt on track 060, one report every 10 s. */
function flown(profile: {
  /** Ground speed, m/s. */
  gs: number;
  /** Altitude at the first report, m. */
  alt: number;
  /** Vertical rate, m/s. */
  vr: number;
}): Trace {
  const start = fromLatLon(50.03, 8.57);
  const cols = {
    t: [] as number[],
    lat: [] as number[],
    lon: [] as number[],
    alt: [] as number[],
  };
  for (let s = 0; s <= SPAN; s += 10) {
    const [lat, lon] = toLatLon(destination(start, 60, profile.gs * s));
    cols.t.push(T0 + s);
    cols.lat.push(lat);
    cols.lon.push(lon);
    cols.alt.push(profile.alt + profile.vr * s);
  }
  const n = cols.t.length;
  const leg: TraceLeg = {
    start: T0,
    end: T0 + SPAN,
    ongoing: false,
    ...cols,
    gs: Array(n).fill(profile.gs),
    trk: Array(n).fill(null),
    gnd: Array(n).fill(false),
  };
  return {
    icao24: ICAO,
    serverTime: T0 + SPAN,
    fetchedAt: T0 + SPAN,
    staleReason: null,
    sources: ["test"],
    attribution: [],
    legs: [leg],
  };
}

const PROFILES = {
  cruise: { gs: 235, alt: 10_668, vr: 0 },
  climb: { gs: 160, alt: 600, vr: 8 },
  descent: { gs: 180, alt: 10_500, vr: -7 },
} as const;

/** The history line as the scene draws it, at true height: metres from the globe's centre. */
function line(trace: Trace) {
  return tracePaths(trace).map((path) => path.map(metric));
}
function metric(p: Pick<PathPoint, "lon" | "lat" | "altitude">) {
  return airPoint(p, 1).multiplyScalar(R);
}
/** Distance in metres from a drawn position to the nearest point of the history line. */
function offLine(
  lines: ReturnType<typeof line>,
  p: { lon: number; lat: number; altitude: number },
) {
  const at = metric(p);
  let best = Infinity;
  for (const points of lines)
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1],
        ab = points[i].clone().sub(a);
      const f = Math.min(
        1,
        Math.max(0, at.clone().sub(a).dot(ab) / ab.lengthSq()),
      );
      best = Math.min(best, a.clone().addScaledVector(ab, f).distanceTo(at));
    }
  return best;
}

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

/** Seconds from the end of the trace to live time. */
const LIVE_AFTER = 600;
const RENDER_DELAY = 35;

/** Flight mode on a live source, tracking the aircraft of `trace`, paused at the live end. */
async function tracking(trace: Trace) {
  vi.useFakeTimers();
  let wall = (T0 + SPAN + LIVE_AFTER + RENDER_DELAY) * 1000;
  vi.setSystemTime(wall);
  const live = {
    lat: 52,
    lon: 13,
    altitude: 36000,
    heading: 60,
    speed: 450,
  };
  const tracked: Flight = {
    icao24: ICAO,
    callsign: "DLH4AB",
    position: () => live,
  };
  const base = new StubLiveSource();
  let answer: (r: TraceResult) => void = () => {};
  const src: FlightSource = {
    label: base.label,
    capabilities: base.capabilities,
    flights: () => [tracked],
    renderDelayS: () => RENDER_DELAY,
    subscribe: () => () => {},
    trace: () => new Promise<TraceResult>((a) => (answer = a)),
  };
  const app = new Explorer(src);
  app.connect();
  app.track(ICAO);
  answer({ kind: "found", trace });
  await vi.advanceTimersByTimeAsync(0);
  app.select(tracked);
  app.playing = false;
  app.tick(0);
  const poser = new ChasePoser();
  const lines = line(trace);
  /**
   * One drawn frame, as MapViewport and the scene do it: the app advances by
   * the frame time, the scene poses the selected aircraft with the live
   * source's chase damping. Returns how far the drawn aircraft is from the
   * history-line point of the same (scrubbed) time.
   */
  function frame(elapsed = 1 / FPS) {
    wall += elapsed * 1000;
    vi.setSystemTime(wall);
    const t = app.tick(elapsed);
    const { now: drawn, smoothed } = poser.pose(app.drawnSelected!, t, DAMPING);
    const want = sampleTrace(trace, app.scrub!.t).position;
    return {
      smoothed,
      horizontal: metres(drawn, want),
      altitude: Math.abs(drawn.altitude - want.altitude) * METRES_PER_FOOT,
      offLine: offLine(lines, drawn),
    };
  }
  return { app, frame };
}

/** The largest errors over frames. */
function worst(
  frames: ReturnType<Awaited<ReturnType<typeof tracking>>["frame"]>[],
) {
  const max = (key: "horizontal" | "altitude" | "offLine") =>
    Math.max(...frames.map((f) => f[key]));
  return {
    horizontal: max("horizontal"),
    altitude: max("altitude"),
    offLine: max("offLine"),
  };
}
const round = (w: ReturnType<typeof worst>) => ({
  horizontal: +w.horizontal.toFixed(1),
  altitude: +w.altitude.toFixed(1),
  offLine: +w.offLine.toFixed(1),
});
const ALIGNED = { horizontal: 0, altitude: 0, offLine: 0 };
/** Fail with the errors in metres when any is over the tolerance. */
function expectAligned(w: ReturnType<typeof worst>) {
  const over = Object.values(w).some((m) => m > TOLERANCE_M);
  expect(over ? round(w) : ALIGNED).toEqual(ALIGNED);
}

describe("chase: the scrubbed aircraft sits on its history line", () => {
  for (const [name, profile] of Object.entries(PROFILES)) {
    const trace = flown(profile);
    for (const [speed, presses] of [
      [1, 0],
      [10, 1],
      [60, 2],
      [600, 3],
    ] as const) {
      test(`${name}, playback ${speed}×`, async () => {
        const { app, frame } = await tracking(trace);
        app.scrubTo(T0 + 60);
        frame();
        for (let i = 0; i < presses; i++) app.dispatch({ type: "speed" });
        expect(app.speed).toBe(speed);
        app.togglePlay();
        // 15 s of frames, or less to stay inside the 1200 s trace: at 60×
        // that is 900 s of it, at 600× 1.5 s of frames.
        const seconds = Math.min(15, 900 / speed);
        const frames = [];
        for (let i = 0; i < seconds * FPS; i++) frames.push(frame());
        expect(app.scrub!.phase).toBe("leg");
        expectAligned(worst(frames));
      });
    }

    test(`${name}, dragging the slider`, async () => {
      const { app, frame } = await tracking(trace);
      app.scrubTo(T0 + 60);
      frame();
      // A 2 s drag over 800 s of history, then 1 s held.
      const frames = [];
      for (let i = 1; i <= 2 * FPS; i++) {
        app.scrubTo(T0 + 60 + (800 * i) / (2 * FPS));
        frames.push(frame());
      }
      for (let i = 0; i < FPS; i++) frames.push(frame());
      expectAligned(worst(frames));
    });
  }

  test("back at the live end the chased aircraft is smoothed again", async () => {
    const { app, frame } = await tracking(flown(PROFILES.cruise));
    app.scrubTo(T0 + 60);
    expect(frame().smoothed).toBe(false);
    app.toLive();
    expect(frame().smoothed).toBe(true);
    expect(app.scrub!.phase).toBe("live");
    expect(app.drawnSelected).toBe(app.selected);
  });

  test("on the ground the aircraft and the line are both on the surface", () => {
    // A high airport: reported 1650 m on the ground, then airborne.
    const air = flown({ gs: 60, alt: 1650, vr: 0 });
    const trace: Trace = {
      ...air,
      legs: air.legs.map((leg) => ({
        ...leg,
        gnd: leg.gnd.map((_, i) => i < 4),
      })),
    };
    const at = sampleTrace(trace, T0 + 15);
    expect(at.ground).toBe(true);
    expect(at.position.altitude).toBe(0);
    expect(offLine(line(trace), at.position)).toBeLessThan(TOLERANCE_M);
  });
});

/**
 * A stand-in for the MapLibre map with the rule of its camera (MapLibre GL JS
 * 6.22, `Camera._drawnElevation`): with the center clamped to the ground and
 * no terrain, the map is drawn with its center at elevation 0, whatever
 * `jumpTo({ elevation })` set; unclamped, at the set elevation.
 */
class FakeMap implements CameraMap {
  private clamped = true;
  private elevation = 0;
  getCenterClampedToGround() {
    return this.clamped;
  }
  setCenterClampedToGround(clamped: boolean) {
    this.clamped = clamped;
  }
  jumpTo(camera: { elevation?: number }) {
    if (camera.elevation !== undefined) this.elevation = camera.elevation;
  }
  /** Metres from the point the camera orbits (the aircraft) down to the drawn ground. */
  get groundBelowCenter() {
    return this.clamped ? 0 : this.elevation;
  }
}

function chaseView(altitudeM: number): ChaseView {
  return {
    center: [8.57, 50.03],
    elevation: altitudeM,
    // As the scene: about 1 km at the runway, more with height.
    distance: 0.00016 + (1.35 * altitudeM) / R,
    pitch: 70,
    bearing: 60,
    offsetX: 0,
    offsetY: 0,
  };
}

describe("chase: the basemap's ground is below the aircraft by its altitude", () => {
  for (const [name, altitudeM] of [
    ["cruise", 10_668],
    ["climb", 2_400],
    ["descent", 5_200],
    ["on the runway", 0],
  ] as const)
    test(name, () => {
      const map = new FakeMap();
      map.jumpTo(aimChase(map, chaseView(altitudeM), 800));
      expect(
        Math.abs(map.groundBelowCenter - altitudeM),
        `ground drawn ${map.groundBelowCenter} m below the aircraft, flying at ${altitudeM} m`,
      ).toBeLessThan(TOLERANCE_M);
    });

  test("the local map gets its center back on the ground", () => {
    const map = new FakeMap();
    map.jumpTo(aimChase(map, chaseView(10_668), 800));
    aimLocal(map);
    expect(map.getCenterClampedToGround()).toBe(true);
  });

  test("the zoom puts the map camera at the three.js camera's distance", () => {
    const view = chaseView(10_668);
    const { zoom } = aimChase(new FakeMap(), view, 800);
    // MapLibre: the camera is the focal length in pixels from its center.
    const focalPx = 800 / (2 * Math.tan((CHASE_FOV_DEG * Math.PI) / 360));
    const pxPerMetre =
      (512 * 2 ** zoom) /
      (2 * Math.PI * R * Math.cos((view.center[1] * Math.PI) / 180));
    expect(focalPx / pxPerMetre).toBeCloseTo(view.distance * R, 3);
  });
});

describe("known limit: the history line follows the globe, the basemap is flat", () => {
  // Level flight at 10 668 m: how far a point of the line, d metres along
  // the ground from the aircraft, is drawn below its altitude over the flat map.
  const sink = (d: number) => {
    const h = 10_668 / METRES_PER_FOOT;
    const here = { lon: 8.57, lat: 50.03, altitude: h };
    const [lat, lon] = toLatLon(destination(fromLatLon(50.03, 8.57), 60, d));
    const up = airPoint({ ...here, altitude: 0 }, 1);
    const above = airPoint({ lon, lat, altitude: h }, 1).sub(up).dot(up) * R;
    return 10_668 - above;
  };
  test("within 30 km of the aircraft it sinks less than 75 m", () => {
    expect(sink(30_000)).toBeGreaterThan(0);
    expect(sink(30_000)).toBeLessThan(75);
  });
  test("at 370 km it has sunk by the whole cruise altitude", () => {
    expect(sink(370_000)).toBeGreaterThan(10_000);
  });
});
