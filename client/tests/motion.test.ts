import { describe, expect, test } from "vitest";
import { EARTH_RADIUS_M } from "../src/domain/earth.ts";
import {
  ClockOffset,
  DEFAULT_MOTION_CONFIG,
  MotionModel,
  angularDistance,
  drawDelayS,
  fromLatLon,
  motionConfig,
  type DrawState,
  type MotionSample,
} from "../src/motion/index.ts";
import {
  syntheticFlight,
  type SyntheticFlight,
} from "../src/motion/synthetic.ts";

const R = EARTH_RADIUS_M;

/** Deterministic PRNG (mulberry32) for the property tests. */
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

const metres = (a: DrawState, b: DrawState) =>
  angularDistance(a.pos, b.pos) * R;

/** A whole-second sample of the flight's true state at time t. */
const sampleAt = (f: SyntheticFlight, t: number): MotionSample =>
  f.sample(Math.floor(t));

/**
 * Feeds samples every `every` s (with whole-second timestamps) and draws frames every `dt` s.
 * Returns the frames of aircraft "a".
 */
function run(
  f: SyntheticFlight,
  opts: {
    every: number;
    dt: number;
    until: number;
    config?: Parameters<typeof motionConfig>[0];
    jitter?: () => number;
  },
) {
  const model = new MotionModel(opts.config);
  const frames: { now: number; s: DrawState }[] = [];
  let nextPoll = 0;
  for (let now = 0; now <= opts.until; now += opts.dt) {
    while (now >= nextPoll) {
      model.ingest(
        "a",
        sampleAt(f, nextPoll - (opts.jitter?.() ?? 0)),
        nextPoll,
      );
      nextPoll += opts.every;
    }
    const s = model.frame(now).find((x) => x.id === "a");
    if (s) frames.push({ now, s });
  }
  return { model, frames };
}

/** Largest step between frames, as a ratio over the true speed (plus an epsilon in metres). */
function worstStep(
  frames: { now: number; s: DrawState }[],
  maxSpeed: number,
  epsM = 1,
) {
  let worst = 0;
  for (let i = 1; i < frames.length; i++) {
    const dt = frames[i].now - frames[i - 1].now;
    const step = metres(frames[i].s, frames[i - 1].s);
    worst = Math.max(worst, step / (maxSpeed * dt + epsM));
  }
  return worst;
}

describe("MotionConfig", () => {
  test("defaults put the draw delay at the next poll plus the margin", () => {
    expect(DEFAULT_MOTION_CONFIG.nextPollS).toBe(30);
    expect(DEFAULT_MOTION_CONFIG.marginS).toBe(5);
    expect(drawDelayS(DEFAULT_MOTION_CONFIG)).toBe(35);
    expect(drawDelayS(motionConfig({ nextPollS: 65 }))).toBe(70);
    expect(drawDelayS(motionConfig({ delayS: 12 }))).toBe(12);
  });

  test("rejects invalid values", () => {
    expect(() => motionConfig({ drMaxS: -1 })).toThrow(/drMaxS/);
    expect(() =>
      motionConfig({ staleRemoveS: 10, staleFadeStartS: 60 }),
    ).toThrow(/staleRemoveS/);
    expect(() => motionConfig({ errorDecayS: Number.NaN })).toThrow(
      /errorDecayS/,
    );
  });
});

describe("continuity", () => {
  test("property: consistent samples never make the aircraft jump", () => {
    const rand = rng(7);
    for (let trial = 0; trial < 25; trial++) {
      const every = [5, 10, 30, 65][trial % 4];
      const f = syntheticFlight({
        lat: rand() * 160 - 80,
        lon: rand() * 360 - 180,
        heading: rand() * 360,
        speed: 120 + rand() * 150,
        legs: [
          { s: 60 + rand() * 120 },
          { s: 30 + rand() * 60, turn: (rand() - 0.5) * 3 },
          { s: 60 + rand() * 120, vs: (rand() - 0.5) * 20 },
          { s: 30 + rand() * 60, turn: (rand() - 0.5) * 3 },
        ],
      });
      const { frames } = run(f, {
        every,
        dt: 1 / 30,
        until: 400,
        config: { nextPollS: every },
      });
      expect(frames.length).toBeGreaterThan(100);
      expect(worstStep(frames, f.maxSpeed)).toBeLessThan(1.15);
    }
  });

  test("whole-second timestamps with poll jitter stay continuous", () => {
    const rand = rng(11);
    const f = syntheticFlight({
      lat: 40,
      lon: -100,
      heading: 80,
      speed: 230,
      legs: [{ s: 90 }, { s: 60, turn: 3 }, { s: 200 }],
    });
    const { frames } = run(f, {
      every: 30,
      dt: 1 / 60,
      until: 340,
      jitter: () => rand() * 4,
    });
    expect(worstStep(frames, f.maxSpeed)).toBeLessThan(1.15);
  });

  test("crossing the antimeridian is continuous and keeps longitude in range", () => {
    const f = syntheticFlight({
      lat: 10,
      lon: 179.5,
      heading: 90,
      speed: 250,
      legs: [{ s: 60 }, { s: 30, turn: 1 }, { s: 400 }],
    });
    const { frames } = run(f, { every: 30, dt: 1 / 30, until: 400 });
    const lons = frames.map((x) => x.s.lon);
    expect(lons.some((l) => l > 179)).toBe(true);
    expect(lons.some((l) => l < -179)).toBe(true);
    for (const l of lons) expect(l >= -180 && l <= 180).toBe(true);
    expect(worstStep(frames, f.maxSpeed)).toBeLessThan(1.15);
  });

  test("flying over the pole is continuous", () => {
    const f = syntheticFlight({
      lat: 89,
      lon: 20,
      heading: 0,
      speed: 250,
      legs: [{ s: 600 }],
    });
    const { frames } = run(f, { every: 30, dt: 1 / 30, until: 600 });
    expect(Math.max(...frames.map((x) => x.s.lat))).toBeGreaterThan(89.9);
    expect(worstStep(frames, f.maxSpeed)).toBeLessThan(1.15);
  });
});

describe("accuracy", () => {
  test("Hermite tracks a turn far better than linear interpolation", () => {
    const f = syntheticFlight({
      lat: 45,
      lon: 7,
      heading: 0,
      speed: 240,
      legs: [{ s: 400, turn: 1.5 }],
    });
    const model = new MotionModel({ nextPollS: 60 });
    for (let t = 0; t <= 300; t += 60) model.ingest("a", f.sample(t), t + 35);
    let hermite = 0;
    let linear = 0;
    for (let tau = 60; tau <= 240; tau += 1) {
      const s = model.frame(tau + model.delayS).find((x) => x.id === "a")!;
      const truth = fromLatLon(...f.at(tau).latLon);
      hermite = Math.max(hermite, angularDistance(s.pos, truth) * R);
      const k = Math.floor(tau / 60) * 60;
      const a = fromLatLon(...f.at(k).latLon);
      const b = fromLatLon(...f.at(k + 60).latLon);
      const u = (tau - k) / 60;
      const lin = a.map((x, i) => x + u * (b[i] - x)) as [
        number,
        number,
        number,
      ];
      linear = Math.max(linear, angularDistance(lin, truth) * R);
    }
    expect(hermite * 4).toBeLessThan(linear);
    expect(hermite).toBeLessThan(150);
  });

  test("heading follows the curve and altitude does not overshoot a level-off", () => {
    const f = syntheticFlight({
      lat: 30,
      lon: 30,
      heading: 45,
      speed: 200,
      legs: [{ s: 60, vs: 15 }, { s: 200 }],
    });
    const { frames } = run(f, { every: 30, dt: 0.5, until: 260 });
    const top = f.at(60).alt;
    for (const { s } of frames) expect(s.alt).toBeLessThanOrEqual(top + 1);
    const mid = frames.find((x) => x.now === 150)!.s;
    expect(Math.abs(mid.heading - 45)).toBeLessThan(1);
  });
});

test("altitude stays between samples when the reported vertical rate lags", () => {
  const model = new MotionModel({ delayS: 0 });
  const s = (t: number, alt: number, vr: number): MotionSample => ({
    t,
    lat: 0,
    lon: t / 1000,
    alt,
    gs: 100,
    trk: 90,
    vr,
  });
  [
    s(0, 1000, 10),
    s(30, 1300, 10),
    s(60, 1300, 10),
    s(90, 1300, 0),
    s(120, 1300, 0),
  ].forEach((x) => model.ingest("a", x, x.t));
  for (let tau = 0; tau <= 120; tau += 0.5) {
    const alt = model.frame(tau)[0].alt;
    expect(alt).toBeGreaterThanOrEqual(1000 - 1e-6);
    expect(alt).toBeLessThanOrEqual(1300 + 1e-6);
  }
});

describe("dead reckoning and stale state", () => {
  test("phases go interpolated → predicted → stale → removed with a fade", () => {
    const f = syntheticFlight({
      lat: 0,
      lon: 0,
      heading: 90,
      speed: 200,
      legs: [{ s: 1000 }],
    });
    const model = new MotionModel();
    const D = model.delayS;
    model.ingest("a", f.sample(0), 0);
    model.ingest("a", f.sample(30), 30);
    const at = (age: number) =>
      model.frame(30 + age + D).find((x) => x.id === "a");
    expect(at(-10)!.phase).toBe("interpolated");
    const p = at(30)!;
    expect(p.phase).toBe("predicted");
    expect(
      angularDistance(p.pos, fromLatLon(...f.at(60).latLon)) * R,
    ).toBeLessThan(1);
    expect(at(60)!.phase).toBe("predicted");
    const s1 = at(70)!;
    expect(s1.phase).toBe("stale");
    expect(
      angularDistance(s1.pos, fromLatLon(...f.at(90).latLon)) * R,
    ).toBeLessThan(1);
    expect(s1.opacity).toBeCloseTo(1 - 10 / 60, 5);
    expect(at(90)!.opacity).toBeCloseTo(0.5, 5);
    expect(at(121)).toBeUndefined();
    expect(model.size).toBe(0);
  });

  test("drMaxS and the stale timings come from the config", () => {
    const f = syntheticFlight({
      lat: 0,
      lon: 0,
      heading: 90,
      speed: 200,
      legs: [{ s: 1000 }],
    });
    const model = new MotionModel({
      drMaxS: 10,
      staleFadeStartS: 20,
      staleRemoveS: 30,
      delayS: 0,
    });
    model.ingest("a", f.sample(0), 0);
    expect(model.frame(5)[0].phase).toBe("predicted");
    const held = model.frame(15)[0];
    expect(held.phase).toBe("stale");
    expect(
      angularDistance(held.pos, fromLatLon(...f.at(10).latLon)) * R,
    ).toBeLessThan(1);
    expect(model.frame(25)[0].opacity).toBeCloseTo(0.5, 5);
    expect(model.frame(31)).toHaveLength(0);
  });

  test("rm removes an aircraft at once", () => {
    const model = new MotionModel({ delayS: 0 });
    model.ingest(
      "a",
      { t: 0, lat: 1, lon: 1, alt: 1000, gs: 100, trk: 0, vr: 0 },
      0,
    );
    expect(model.frame(1)).toHaveLength(1);
    model.remove("a");
    expect(model.frame(2)).toHaveLength(0);
  });

  test("a new aircraft fades in", () => {
    const model = new MotionModel({ delayS: 0, fadeInS: 0.5 });
    model.ingest(
      "a",
      { t: 10, lat: 1, lon: 1, alt: 1000, gs: 100, trk: 0, vr: 0 },
      10,
    );
    expect(model.frame(10)[0].opacity).toBe(0);
    expect(model.frame(10.25)[0].opacity).toBeCloseTo(0.5, 5);
    expect(model.frame(11)[0].opacity).toBe(1);
  });

  test("a new aircraft shows at once even when the draw delay exceeds backExtrapolateMaxS", () => {
    // The Low budget tier: next_poll_s 120, so D = 125 s. A sample as new as
    // the server's poll lies about D ahead of the drawn time.
    const model = new MotionModel({ nextPollS: 120, backExtrapolateMaxS: 60 });
    expect(model.delayS).toBe(125);
    const now = 1000;
    model.ingest(
      "a",
      { t: now - 3, lat: 1, lon: 1, alt: 1000, gs: 100, trk: 0, vr: 0 },
      now,
    );
    model.frame(now); // first drawn frame: the fade-in starts
    const [drawn] = model.frame(now + 1);
    expect(drawn?.opacity).toBe(1);
    expect(drawn?.phase).toBe("predicted");
    // Back-extrapolated along the track: south of the first sample.
    expect(drawn!.lat).toBeLessThan(1);
  });

  test("back extrapolation keeps its limit when the draw delay is shorter", () => {
    const model = new MotionModel({ nextPollS: 30, backExtrapolateMaxS: 60 });
    const now = 1000;
    // 61 s ahead of the drawn time (now - 35): not drawn yet.
    model.ingest(
      "a",
      { t: now - 35 + 61, lat: 1, lon: 1, alt: 1000, gs: 100, trk: 0, vr: 0 },
      now,
    );
    expect(model.frame(now)).toHaveLength(0);
  });
});

describe("error correction", () => {
  // Dead reckoning goes straight while the aircraft turns, so the next sample disagrees.
  const turning = syntheticFlight({
    lat: 50,
    lon: 10,
    heading: 0,
    speed: 230,
    legs: [{ s: 30 }, { s: 400, turn: 0.4 }],
  });

  test("a small disagreement becomes an offset that decays with errorDecayS", () => {
    const model = new MotionModel({ delayS: 0, errorDecayS: 1.5 });
    model.ingest("a", turning.sample(0), 0);
    model.ingest("a", turning.sample(30), 30);
    const before = model.frame(60)[0];
    model.ingest("a", turning.sample(60), 60);
    const after = model.frame(60)[0];
    expect(metres(before, after)).toBeLessThan(0.5);
    const err0 =
      angularDistance(after.pos, fromLatLon(...turning.at(60).latLon)) * R;
    expect(err0).toBeGreaterThan(200);
    expect(err0).toBeLessThan(20_000);
    const later = model.frame(61.5)[0];
    const err1 =
      angularDistance(later.pos, fromLatLon(...turning.at(61.5).latLon)) * R;
    expect(err1 / err0).toBeGreaterThan(Math.exp(-1) * 0.9);
    expect(err1 / err0).toBeLessThan(Math.exp(-1) * 1.1);
    // Ten time constants later the offset is gone: the drawn position equals a model without one.
    const plain = new MotionModel({ delayS: 0 });
    for (const t of [0, 30, 60]) plain.ingest("a", turning.sample(t), t);
    expect(metres(model.frame(75)[0], plain.frame(75)[0])).toBeLessThan(0.1);
  });

  test("a disagreement over crossfadeKm cross-fades instead", () => {
    const model = new MotionModel({
      delayS: 0,
      crossfadeKm: 20,
      crossfadeS: 0.4,
    });
    model.ingest(
      "a",
      { t: 0, lat: 0, lon: 0, alt: 10_000, gs: 200, trk: 90, vr: 0 },
      0,
    );
    model.ingest(
      "a",
      { t: 30, lat: 0, lon: 0.054, alt: 10_000, gs: 200, trk: 90, vr: 0 },
      30,
    );
    model.frame(40); // drawn and faded in before the jump
    const before = model.frame(50)[0];
    model.ingest(
      "a",
      { t: 50, lat: 1, lon: 0.09, alt: 10_000, gs: 200, trk: 90, vr: 0 },
      50,
    );
    const a = model.frame(50)[0];
    expect(a.ghost).toBeDefined();
    expect(metres(a.ghost as DrawState, before)).toBeLessThan(0.5);
    expect(a.ghost!.opacity).toBeCloseTo(1, 5);
    expect(a.opacity).toBeCloseTo(0, 5);
    const b = model.frame(50.2)[0];
    expect(b.ghost!.opacity).toBeCloseTo(0.5, 5);
    expect(b.opacity).toBeCloseTo(0.5, 5);
    const c = model.frame(50.5)[0];
    expect(c.ghost).toBeUndefined();
    expect(c.opacity).toBe(1);
    expect(c.lat).toBeCloseTo(1, 2);
  });

  test("repeated or older samples are ignored", () => {
    const model = new MotionModel({ delayS: 0 });
    model.ingest(
      "a",
      { t: 10, lat: 0, lon: 0, alt: 0, gs: 100, trk: 0, vr: 0 },
      10,
    );
    model.ingest(
      "a",
      { t: 10, lat: 5, lon: 5, alt: 0, gs: 100, trk: 0, vr: 0 },
      11,
    );
    model.ingest(
      "a",
      { t: 9, lat: 5, lon: 5, alt: 0, gs: 100, trk: 0, vr: 0 },
      11,
    );
    expect(model.frame(10)[0].lat).toBeCloseTo(0, 6);
  });
});

describe("MotionFrame buffers", () => {
  const sample = (lat: number, t = 0): MotionSample => ({
    t,
    lat,
    lon: 1,
    alt: 1000,
    gs: 100,
    trk: 0,
    vr: 0,
  });

  test("draw reuses one frame and its buffers", () => {
    const model = new MotionModel({ delayS: 0 });
    model.ingest("a", sample(1), 0);
    const first = model.draw(1);
    const { pos, vel, alt, drawn } = first;
    const second = model.draw(2);
    expect(second).toBe(first);
    expect(second.pos).toBe(pos);
    expect(second.vel).toBe(vel);
    expect(second.alt).toBe(alt);
    expect(second.drawn).toBe(drawn);
  });

  test("the buffers hold what frame() reports", () => {
    const model = new MotionModel({ delayS: 0 });
    for (let i = 0; i < 5; i++) model.ingest(`a${i}`, sample(i), 0);
    model.frame(1); // first drawn frame: the fade-in starts
    const states = model.frame(2);
    const f = model.draw(2);
    expect(states).toHaveLength(5);
    for (const s of states) {
      const i = f.indexOf(s.id);
      expect(i).toBeGreaterThanOrEqual(0);
      expect([...f.pos.subarray(i * 3, i * 3 + 3)]).toEqual([...s.pos]);
      expect(f.alt[i]).toBe(s.alt);
      expect(f.heading[i]).toBe(s.heading);
      expect(f.speed[i]).toBe(s.speed);
      expect(f.opacity[i]).toBe(s.opacity);
      expect(f.ids[i]).toBe(s.id);
    }
    expect(f.indexOf("unknown")).toBe(-1);
  });

  test("a freed slot is reused, and the buffers grow only for a larger fleet", () => {
    const model = new MotionModel({ delayS: 0 });
    for (let i = 0; i < 100; i++) model.ingest(`a${i}`, sample(i * 0.5), 0);
    const f = model.draw(1);
    expect(f.count).toBe(100);
    const pos = f.pos;
    const slot = f.indexOf("a7");
    model.remove("a7");
    expect(f.indexOf("a7")).toBe(-1);
    model.ingest("b", sample(80), 0);
    model.draw(1);
    expect(f.indexOf("b")).toBe(slot);
    expect(f.count).toBe(100);
    expect(f.pos).toBe(pos);
  });
});

describe("segment cache", () => {
  // Two samples 10 s apart; `lat` moves the whole segment.
  const feed = (model: MotionModel, id: string, lat: number, now = 0) => {
    for (const t of [0, 10])
      model.ingest(
        id,
        {
          t,
          lat: lat + t * 0.01,
          lon: 5,
          alt: 1000 + lat,
          gs: 110,
          trk: 0,
          vr: lat,
        },
        now,
      );
  };
  const drawnAt = (model: MotionModel, id: string, now: number) =>
    model.frame(now).find((s) => s.id === id);
  /** A model that saw only `id`: its draws cannot use another track's cache. */
  const fresh = (id: string, lat: number, now: number) => {
    const model = new MotionModel({ delayS: 0 });
    feed(model, id, lat, now);
    return model;
  };

  test("another aircraft in a reused slot gets its own segment", () => {
    const model = new MotionModel({ delayS: 0 });
    feed(model, "a", 0);
    drawnAt(model, "a", 4); // caches a's segment 0..10
    const slot = model.draw(4).indexOf("a");
    model.remove("a");
    feed(model, "b", 3, 5); // same knot times, other positions
    const want = fresh("b", 3, 5);
    for (const now of [5, 6, 9]) {
      expect(drawnAt(model, "b", now)).toEqual(drawnAt(want, "b", now));
    }
    expect(model.draw(9).indexOf("b")).toBe(slot);
  });

  test("a restarted track does not reuse its old segment", () => {
    const model = new MotionModel({ delayS: 0 });
    feed(model, "a", 0);
    drawnAt(model, "a", 4);
    model.remove("a");
    feed(model, "a", -2, 5);
    const want = fresh("a", -2, 5);
    for (const now of [5, 6, 9]) {
      expect(drawnAt(model, "a", now)).toEqual(drawnAt(want, "a", now));
    }
  });

  test("a sample that arrives mid-segment keeps the drawn segment, then the next one is used", () => {
    const third = {
      t: 20,
      lat: 0.3,
      lon: 5.05,
      alt: 1500,
      gs: 120,
      trk: 20,
      vr: 2,
    };
    const model = new MotionModel({ delayS: 0 });
    feed(model, "a", 0);
    const before = drawnAt(model, "a", 4);
    model.ingest("a", third, 4); // the segment at tau = 4 does not change
    const want = new MotionModel({ delayS: 0 });
    feed(want, "a", 0);
    want.ingest("a", third, 0);
    expect(drawnAt(want, "a", 4)).toEqual(before);
    for (const now of [6, 10, 12, 19]) {
      expect(drawnAt(model, "a", now)).toEqual(drawnAt(want, "a", now));
    }
  });
});

describe("ClockOffset", () => {
  test("first observation sets the offset; later ones are smoothed and slewed", () => {
    const c = new ClockOffset({
      clockAlpha: 0.5,
      clockResetS: 5,
      clockMaxSlew: 0.1,
    });
    c.observe(1000, 900);
    expect(c.serverNow(900)).toBe(1000);
    c.observe(1003, 900.5); // raw offset 102.5, target 101.25
    expect(c.offset).toBeCloseTo(101.25, 6);
    expect(c.serverNow(901)).toBeCloseTo(1001.1, 6); // 1 s × 0.1 s/s of slew
    expect(c.serverNow(911)).toBeCloseTo(1012.1, 6);
    expect(c.serverNow(921)).toBeCloseTo(1022.25, 6); // reached the target
  });

  test("a jump beyond clockResetS resets at once", () => {
    const c = new ClockOffset({
      clockAlpha: 0.1,
      clockResetS: 5,
      clockMaxSlew: 0.05,
    });
    c.observe(1000, 900);
    c.observe(2000, 910);
    expect(c.serverNow(910)).toBe(2000);
  });

  test("uses the request midpoint when the send time is known", () => {
    const c = new ClockOffset();
    c.observe(1000, 902, 900);
    expect(c.offset).toBe(99);
  });
});
