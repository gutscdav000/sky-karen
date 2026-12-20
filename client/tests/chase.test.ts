import { describe, expect, test } from "vitest";
import { EARTH_RADIUS_M } from "../src/domain/earth.ts";
import {
  ChaseSmoother,
  DEFAULT_MOTION_CONFIG,
  MotionModel,
  angularDistance,
  fromLatLon,
  motionConfig,
  type ChasePose,
  type ChaseTarget,
  type DrawState,
} from "../src/motion/index.ts";
import {
  syntheticFlight,
  type SyntheticFlight,
} from "../src/motion/synthetic.ts";
import { parseMotionOverrides } from "../src/motion/params.ts";

const R = EARTH_RADIUS_M;
const FPS = 60;
const FT = 0.3048;

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const target = (s: DrawState): ChaseTarget => ({
  lat: s.lat,
  lon: s.lon,
  alt: s.alt,
  speed: s.speed,
  heading: s.heading,
  vr: s.vr,
  stale: s.phase === "stale",
});

interface Frame {
  now: number;
  raw: DrawState;
  pose: ChasePose;
}

/**
 * A mock-live replay: polls every `every` s with ±1 s jitter, each reporting a position up to
 * 3 s old in whole seconds, with Gaussian position noise, altitude in 25 ft steps (as ADS-B
 * reports it) plus noise, and a noisy vertical rate. The motion model draws the aircraft at
 * 60 fps and the chase smoother follows it.
 */
function replay(
  f: SyntheticFlight,
  opts: {
    until: number;
    every?: number;
    noiseM?: number;
    altNoiseM?: number;
    vrNoise?: number;
    seed?: number;
    config?: Parameters<typeof motionConfig>[0];
  },
): Frame[] {
  const rand = rng(opts.seed ?? 1);
  const gauss = () =>
    Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());
  const every = opts.every ?? 30;
  const model = new MotionModel(opts.config);
  const smoother = new ChaseSmoother(model.config);
  const frames: Frame[] = [];
  let nextPoll = 0;
  let last: number | null = null;
  for (let i = 0; i <= opts.until * FPS; i++) {
    const now = i / FPS;
    while (now >= nextPoll) {
      const t = Math.floor(nextPoll + (rand() * 2 - 1) - rand() * 3);
      const s = f.sample(t);
      const k = (180 / Math.PI / R) * (opts.noiseM ?? 0);
      s.lat += gauss() * k;
      s.lon += (gauss() * k) / Math.cos((s.lat * Math.PI) / 180);
      s.alt =
        Math.round((s.alt! + gauss() * (opts.altNoiseM ?? 0)) / (25 * FT)) *
        25 *
        FT;
      s.vr = s.vr! + gauss() * (opts.vrNoise ?? 0);
      model.ingest("a", s, nextPoll);
      nextPoll += every;
    }
    const raw = model.frame(now).find((x) => x.id === "a");
    if (!raw) continue;
    const pose = smoother.step(target(raw), last === null ? 0 : now - last);
    last = now;
    frames.push({ now, raw, pose });
  }
  return frames;
}

const metres = (a: { lat: number; lon: number }, b: typeof a) =>
  angularDistance(fromLatLon(a.lat, a.lon), fromLatLon(b.lat, b.lon)) * R;

/** Drawn speed per frame, m/s: the distance between consecutive drawn positions. */
function speeds(points: { now: number; lat: number; lon: number }[]) {
  const out: number[] = [];
  for (let i = 1; i < points.length; i++)
    out.push(
      metres(points[i], points[i - 1]) / (points[i].now - points[i - 1].now),
    );
  return out;
}

/** Largest change of the drawn speed between consecutive frames. */
function worstSpeedChange(points: { now: number; lat: number; lon: number }[]) {
  const v = speeds(points);
  let worst = 0;
  for (let i = 1; i < v.length; i++)
    worst = Math.max(worst, Math.abs(v[i] - v[i - 1]));
  return worst;
}

/** Sign changes of the drawn vertical velocity, ignoring changes below eps m/s. */
function verticalReversals(points: { now: number; alt: number }[], eps = 1e-3) {
  let sign = 0;
  let flips = 0;
  for (let i = 1; i < points.length; i++) {
    const v =
      (points[i].alt - points[i - 1].alt) / (points[i].now - points[i - 1].now);
    const s = Math.abs(v) < eps ? 0 : Math.sign(v);
    if (s === 0) continue;
    if (sign !== 0 && s !== sign) flips++;
    sign = s;
  }
  return flips;
}

const WARM_UP_S = 40;
const after = (frames: Frame[], t: number) => frames.filter((x) => x.now >= t);
const smoothed = (frames: Frame[]) =>
  frames.map((x) => ({ now: x.now, ...x.pose }));
const drawn = (frames: Frame[]) =>
  frames.map((x) => ({ now: x.now, ...x.raw }));

describe("chase smoothing on a mock-live track at 60 fps", () => {
  const cruise = syntheticFlight({
    lat: 47,
    lon: 8,
    heading: 75,
    speed: 235,
    legs: [],
    tailS: 3600,
  });

  test("steady flight: the drawn speed changes by at most 2 m/s per frame", () => {
    for (const seed of [1, 2, 3]) {
      const frames = after(
        replay(cruise, { until: 600, noiseM: 40, seed }),
        WARM_UP_S,
      );
      expect(worstSpeedChange(smoothed(frames))).toBeLessThanOrEqual(2);
      for (const x of frames) expect(metres(x.pose, x.raw)).toBeLessThan(150);
    }
  });

  test("a short ?delay= makes corrections; the chase view absorbs them", () => {
    for (const seed of [1, 2, 3]) {
      // Delay below the poll interval: every sample corrects a dead-reckoned position.
      const frames = after(
        replay(cruise, {
          until: 600,
          noiseM: 40,
          seed,
          config: { delayS: 20 },
        }),
        WARM_UP_S,
      );
      // The motion model's error offsets alone change the speed by more.
      expect(worstSpeedChange(drawn(frames))).toBeGreaterThan(2);
      expect(worstSpeedChange(smoothed(frames))).toBeLessThanOrEqual(2);
      for (const x of frames) expect(metres(x.pose, x.raw)).toBeLessThan(150);
    }
  });

  test("steady climb: the drawn altitude never reverses", () => {
    const climb = syntheticFlight({
      lat: 50,
      lon: 2,
      heading: 300,
      speed: 160,
      alt: 1500,
      legs: [{ s: 900, vs: 9 }],
    });
    for (const seed of [1, 2, 3, 4]) {
      const frames = after(
        replay(climb, {
          until: 700,
          noiseM: 30,
          altNoiseM: 15,
          vrNoise: 0.8,
          seed,
        }),
        WARM_UP_S,
      );
      expect(verticalReversals(smoothed(frames))).toBe(0);
      expect(worstSpeedChange(smoothed(frames))).toBeLessThanOrEqual(2);
      for (const x of frames)
        expect(Math.abs(x.pose.alt - x.raw.alt)).toBeLessThan(60);
    }
  });

  test("the heading follows the curve through a turn", () => {
    const turn = syntheticFlight({
      lat: 46,
      lon: 8,
      heading: 0,
      speed: 120,
      legs: [{ s: 120 }, { s: 60, turn: 1.5 }, { s: 600 }],
    });
    const frames = after(replay(turn, { until: 400 }), WARM_UP_S);
    const end = frames.at(-1)!;
    expect(Math.abs(end.pose.heading - 90)).toBeLessThan(2);
    for (const x of frames) {
      const d = Math.abs(((x.pose.heading - x.raw.heading + 540) % 360) - 180);
      expect(d).toBeLessThan(5);
    }
  });
});

describe("ChaseSmoother", () => {
  const cfg = { chasePosS: 1, chaseAltS: 3, chaseHeadingS: 2 };
  const still: ChaseTarget = {
    lat: 10,
    lon: 20,
    alt: 1000,
    speed: 0,
    heading: 90,
    vr: 0,
    stale: false,
  };

  test("starts at its target and has no lag in steady motion", () => {
    const s = new ChaseSmoother(cfg);
    const p = s.step({ ...still, speed: 200, vr: 5 }, 0);
    expect(p.lat).toBeCloseTo(10, 9);
    expect(p.lon).toBeCloseTo(20, 9);
    expect(p.speed).toBeCloseTo(200, 6);
    expect(p.vr).toBe(5);
  });

  test("an altitude step settles without overshoot", () => {
    const s = new ChaseSmoother(cfg);
    s.step(still, 0);
    let max = 0;
    let alt = 0;
    for (let i = 0; i < 60 * 30; i++) {
      alt = s.step({ ...still, alt: 1100 }, 1 / 60).alt;
      max = Math.max(max, alt);
    }
    expect(max).toBeLessThanOrEqual(1100 + 1e-9);
    expect(alt).toBeGreaterThan(1099);
  });

  test("the altitude is smoothed more strongly than the position", () => {
    const s = new ChaseSmoother(cfg);
    s.step(still, 0);
    // The same 100 m correction, sideways and up.
    const lat = 10 + (100 / R) * (180 / Math.PI);
    const p = s.step({ ...still, lat, alt: 1100 }, 1);
    const across = metres(p, still);
    expect(across / 100).toBeGreaterThan((p.alt - 1000) / 100);
  });

  test("the camera heading lags the aircraft heading and wraps at north", () => {
    const s = new ChaseSmoother(cfg);
    s.step({ ...still, speed: 100, heading: 350 }, 0);
    let p = s.step({ ...still, speed: 100, heading: 10 }, 1 / 60);
    for (let i = 0; i < 30; i++)
      p = s.step({ ...still, speed: 100, heading: 10 }, 1 / 60);
    // Shortest way: through north, never through south.
    const off = (h: number) => Math.abs(((h - 0 + 540) % 360) - 180);
    expect(off(p.cameraHeading)).toBeLessThan(10);
    expect(off(p.heading)).toBeLessThan(10);
    const ahead = ((p.heading - p.cameraHeading + 540) % 360) - 180;
    expect(ahead).toBeGreaterThan(0);
  });

  test("stale: coasts to a stop without moving backwards", () => {
    const s = new ChaseSmoother(cfg);
    const moving = { ...still, speed: 250, heading: 0 };
    s.step(moving, 0);
    let prevLat = s.step(moving, 1 / 60).lat;
    // The model holds a stale aircraft at its last point (behind the smoothed pose).
    for (let i = 0; i < 60 * 10; i++) {
      const p = s.step({ ...still, stale: true }, 1 / 60);
      expect(p.lat).toBeGreaterThanOrEqual(prevLat - 1e-12);
      prevLat = p.lat;
    }
    expect(s.step({ ...still, stale: true }, 1 / 60).speed).toBeLessThan(0.1);
  });

  test("a long frame gap or reset snaps to the target", () => {
    const s = new ChaseSmoother(cfg);
    s.step(still, 0);
    expect(s.step({ ...still, alt: 5000 }, 2).alt).toBe(5000);
    s.reset();
    expect(s.step({ ...still, lat: 0, lon: 0 }, 0.016).lat).toBeCloseTo(0, 9);
  });
});

describe("chase MotionConfig", () => {
  test("defaults and URL aliases", () => {
    expect(DEFAULT_MOTION_CONFIG.chaseAltS).toBe(3);
    expect(DEFAULT_MOTION_CONFIG.chasePosS).toBeLessThan(
      DEFAULT_MOTION_CONFIG.chaseAltS,
    );
    const { overrides } = parseMotionOverrides(
      "?chaseAlt=5&chasePos=0.5&chaseHeading=4",
    );
    expect(overrides).toEqual({
      chaseAltS: 5,
      chasePosS: 0.5,
      chaseHeadingS: 4,
    });
    expect(() => motionConfig({ chaseAltS: 0 })).toThrow(/chaseAltS/);
  });

  test("the model reports the vertical trend", () => {
    const m = new MotionModel();
    const base = { lat: 0, lon: 0, gs: 100, trk: 90, alt: 1000 };
    m.ingest("a", { ...base, t: 0, vr: 4 }, 35);
    m.ingest("a", { ...base, t: 30, lon: 0.027, alt: 1150, vr: 6 }, 35);
    expect(m.frame(50)[0].vr).toBeCloseTo(5, 9);
  });
});
