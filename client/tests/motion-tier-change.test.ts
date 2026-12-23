// B-10: the server's credit governor changes `next_poll_s` when it moves to
// another tier (30 s, 60 s, 120 s). The draw delay D follows it, so a change
// must not move the draw time `serverNow - D` in one step: every aircraft
// would jump by the flight of the difference and start its fade-in again.
//
// Three simulated flights (a cruise, a turn, a climb) run through the real
// motion path with a poll interval that changes mid-stream, and the drawn
// position is sampled 30 times a second across the change.
import { describe, expect, test } from "vitest";
import { ApiClient } from "../src/api/client.ts";
import type { LiveResponse } from "../src/api/types.ts";
import { LiveSource } from "../src/data/live/source.ts";
import { EARTH_RADIUS_M, FEET_PER_METRE } from "../src/domain/earth.ts";
import { angularDistance, fromLatLon, type Vec3 } from "../src/motion/geo.ts";
import {
  MOTION_PHASES,
  MotionModel,
  type MotionPhase,
  type MotionSample,
} from "../src/motion/model.ts";
import {
  syntheticFlight,
  type SyntheticFlight,
} from "../src/motion/synthetic.ts";
import { WorkerMotion, type WorkerLike } from "../src/motion/worker/client.ts";
import { MotionWorkerHost } from "../src/motion/worker/host.ts";
import type { FromWorker, ToWorker } from "../src/motion/worker/protocol.ts";
import fullJson from "../../contracts/fixtures/v1/live-full.json";

/** Frame time: 30 frames a second. */
const DT = 1 / 30;
/** Age of a position when its snapshot is served, seconds. */
const AGE_S = 3;
/** Polls at the old interval before the change. */
const WARM_POLLS = 5;

/**
 * The bound on the horizontal step between two frames:
 *
 *   step <= STEP_RATIO * (top speed * frame time + 1 m)
 *
 * `top speed * frame time` is what the aircraft really flies in one frame, and
 * the 1 m covers rounding. At a constant poll interval the model stays below a
 * ratio of 1.15 (the bound of the continuity tests in motion.test.ts: the
 * curve between two reports and the slide after a correction may be a little
 * faster than the aircraft). While the draw delay moves to a new value the
 * draw time has to run slower or faster than real time, so the bound here is
 * wider: 1.5, an aircraft drawn at most half as fast again as it flies.
 *
 * A step change of the delay is far outside it: 30 s of flight at 230 m/s in
 * one frame is 6.9 km against 7.7 m, a ratio near 800.
 */
const STEP_RATIO = 1.5;
/** The same bound for altitude: STEP_RATIO * (top vertical rate * frame time + 1 m). */
const CLIMB_MPS = 10;

/** Seconds from t = 0 to the change of interval `from`. */
const changeAt = (from: number) => WARM_POLLS * from;

/** The flights; each manoeuvre spans the change at `changeS`. */
function fleet(changeS: number): Record<string, SyntheticFlight> {
  const tailS = 3000;
  return {
    cruise: syntheticFlight({
      lat: 48,
      lon: 2,
      heading: 75,
      speed: 240,
      legs: [],
      tailS,
    }),
    turn: syntheticFlight({
      lat: 40,
      lon: -100,
      heading: 300,
      speed: 200,
      legs: [{ s: changeS - 60 }, { s: 240, turn: 1 }],
      tailS,
    }),
    climb: syntheticFlight({
      lat: -33,
      lon: 151,
      heading: 190,
      speed: 180,
      alt: 3000,
      legs: [{ s: changeS - 120 }, { s: 480, vs: CLIMB_MPS }],
      tailS,
    }),
  };
}

interface Seen {
  pos: Vec3;
  /** Metres. */
  alt: number;
  opacity: number;
  phase: MotionPhase | undefined;
  /** A cross-fade is running. */
  ghost: boolean;
}

/** One way through the motion code. Times are server seconds. */
interface Rig {
  /** A snapshot at `now` that announces `nextPollS`. */
  poll(now: number, nextPollS: number, rows: [string, MotionSample][]): void;
  /** The drawn aircraft at `now`; an aircraft that is not drawn is missing. */
  frame(now: number): Map<string, Seen>;
}

/** The model itself, as the live source drives it. */
function modelRig(): Rig {
  const model = new MotionModel();
  return {
    poll(now, nextPollS, rows) {
      model.setNextPollS(nextPollS);
      for (const [id, s] of rows) model.ingest(id, s, now);
    },
    frame(now) {
      return new Map(
        model.frame(now).map((s) => [
          s.id,
          {
            pos: s.pos,
            alt: s.alt,
            opacity: s.opacity,
            phase: s.phase,
            ghost: s.ghost !== undefined,
          },
        ]),
      );
    },
  };
}

/** A LiveSource fed with /live responses, read as the app reads it. */
function sourceRig(): Rig {
  const template = fullJson as LiveResponse;
  const source = new LiveSource({
    label: "test",
    client: new ApiClient("/api/v1", () => Promise.reject(new Error("unused"))),
  });
  let ids: string[] = [];
  return {
    poll(now, nextPollS, rows) {
      ids = rows.map(([id]) => id);
      const col = <T>(f: (s: MotionSample) => T) => rows.map(([, s]) => f(s));
      const body: LiveResponse = {
        ...template,
        server_time: now,
        next_poll_s: nextPollS,
        upd: {
          id: ids,
          cs: ids.map(() => null),
          t: col((s) => s.t),
          lat: col((s) => s.lat),
          lon: col((s) => s.lon),
          alt: col((s) => s.alt),
          gs: col((s) => s.gs),
          trk: col((s) => s.trk),
          vr: col((s) => s.vr),
          gnd: ids.map(() => 0),
          src: ids.map(() => 0),
          stale: ids.map(() => 0),
        },
        meta: {},
      };
      source.onPoll({ kind: "data", body, sentS: now, receivedS: now });
    },
    frame(now) {
      // As the app does: the wall clock minus the draw delay.
      const t = now - source.renderDelayS();
      const seen = new Map<string, Seen>();
      for (const id of ids) {
        const p = source.positionOf(id, t);
        const phase = source.telemetryOf(id, t).motion;
        const opacity = p.opacity ?? 1;
        if (opacity === 0 && phase === undefined) continue;
        seen.set(id, {
          pos: fromLatLon(p.lat, p.lon),
          alt: p.altitude / FEET_PER_METRE,
          opacity,
          phase,
          ghost: false,
        });
      }
      return seen;
    },
  };
}

/**
 * The model in the motion worker: WorkerMotion and MotionWorkerHost joined by
 * a port that clones each message as postMessage does. A frame shows what the
 * worker drew for the request before it.
 */
function workerRig(): Rig {
  const toWorker: ToWorker[] = [];
  const toMain: FromWorker[] = [];
  let onMessage: (m: FromWorker) => void = () => {};
  const host = new MotionWorkerHost(
    (msg, transfer) => toMain.push(structuredClone(msg, { transfer })),
    () => 0,
  );
  const worker: WorkerLike = {
    post: (msg, transfer) => toWorker.push(structuredClone(msg, { transfer })),
    listen: (m) => {
      onMessage = m;
    },
    terminate: () => {},
  };
  const engine = new WorkerMotion(worker, {
    onFailure: (reason) => {
      throw new Error(reason);
    },
    now: () => 0,
  });
  const pump = () => {
    while (toWorker.length) host.handle(toWorker.shift()!);
    while (toMain.length) onMessage(toMain.shift()!);
  };
  return {
    poll(now, nextPollS, rows) {
      engine.setNextPollS(nextPollS);
      for (const [id, s] of rows) engine.ingest(id, s, now);
    },
    frame(now) {
      pump();
      const f = engine.draw(now);
      const seen = new Map<string, Seen>();
      for (let i = 0; i < f.count; i++) {
        const id = f.ids[i];
        if (id === null || !f.drawn[i]) continue;
        seen.set(id, {
          pos: [f.pos[i * 3], f.pos[i * 3 + 1], f.pos[i * 3 + 2]],
          alt: f.alt[i],
          opacity: f.opacity[i],
          phase: MOTION_PHASES[f.phase[i]],
          ghost: !Number.isNaN(f.ghostOpacity[i]),
        });
      }
      return seen;
    },
  };
}

interface Report {
  /** Largest horizontal step over `top speed * frame time + 1 m`. */
  stepRatio: number;
  /** Largest altitude step over `top vertical rate * frame time + 1 m`. */
  altRatio: number;
  /** Lowest opacity in the window. */
  minOpacity: number;
  /** Frames in the window where the aircraft was not drawn. */
  missing: number;
  /** Frames in a phase other than `interpolated`. */
  notInterpolated: number;
  stale: number;
  /** Frames with a cross-fade running. */
  ghosts: number;
  /** The frame time of the largest horizontal step, seconds after the change. */
  worstAt: number;
}

/**
 * Polls every `from` s, then from the change on every `to` s. Draws every DT
 * from 40 s before the change, and reports each aircraft over the window from
 * 30 s before the change to the end: every aircraft has faded in by then.
 */
function simulate(rig: Rig, from: number, to: number, afterS: number) {
  const changeS = changeAt(from);
  const flights = fleet(changeS);
  const ids = Object.keys(flights);
  const report: Record<string, Report> = {};
  for (const id of ids)
    report[id] = {
      stepRatio: 0,
      altRatio: 0,
      minOpacity: 1,
      missing: 0,
      notInterpolated: 0,
      stale: 0,
      ghosts: 0,
      worstAt: NaN,
    };
  const prev = new Map<string, Seen>();
  let nextPoll = 0;
  const frames = Math.round((40 + afterS) / DT);
  for (let n = 0; n <= frames; n++) {
    const now = changeS - 40 + n * DT;
    while (now >= nextPoll) {
      // The response at the change is the first to announce the new interval.
      const interval = nextPoll >= changeS ? to : from;
      rig.poll(
        nextPoll,
        interval,
        ids.map((id) => [id, flights[id].sample(Math.floor(nextPoll - AGE_S))]),
      );
      nextPoll += interval;
    }
    const seen = rig.frame(now);
    if (now < changeS - 30) continue;
    for (const id of ids) {
      const r = report[id];
      const s = seen.get(id);
      const p = prev.get(id);
      if (!s) {
        r.missing++;
        prev.delete(id);
        continue;
      }
      r.minOpacity = Math.min(r.minOpacity, s.opacity);
      if (s.phase !== "interpolated") r.notInterpolated++;
      if (s.phase === "stale") r.stale++;
      if (s.ghost) r.ghosts++;
      if (p) {
        const step = angularDistance(s.pos, p.pos) * EARTH_RADIUS_M;
        const ratio = step / (flights[id].maxSpeed * DT + 1);
        if (ratio > r.stepRatio) {
          r.stepRatio = ratio;
          r.worstAt = now - changeS;
        }
        r.altRatio = Math.max(
          r.altRatio,
          Math.abs(s.alt - p.alt) / (CLIMB_MPS * DT + 1),
        );
      }
      prev.set(id, s);
    }
  }
  return report;
}

/** No jump and no flash for any aircraft. */
function expectSmooth(report: Record<string, Report>, label: string) {
  for (const [id, r] of Object.entries(report)) {
    const what = `${label}, ${id}: ${JSON.stringify(r)}`;
    expect(r.stepRatio, what).toBeLessThan(STEP_RATIO);
    expect(r.altRatio, what).toBeLessThan(STEP_RATIO);
    // A flash: a frame where the aircraft is hidden, faded, stale or cross-fading.
    expect(r.missing, what).toBe(0);
    expect(r.minOpacity, what).toBe(1);
    expect(r.stale, what).toBe(0);
    expect(r.ghosts, what).toBe(0);
  }
}

/**
 * [from, to, seconds simulated after the change]: until the draw delay has
 * arrived at its new value and a few polls more.
 */
const CHANGES: [number, number, number][] = [
  [30, 60, 420],
  [60, 120, 600],
  [120, 30, 480],
];
/** The other paths run the same model: the change and the two polls after it. */
const SHORT: [number, number, number][] = CHANGES.map(([from, to]) => [
  from,
  to,
  2 * to + 10,
]);
/** The simulations are long, and the test machines are slow. */
const TIMEOUT_MS = 60_000;

describe("constant poll interval (the control)", () => {
  test.each([30, 60, 120])(
    "every %i s: no jump, no flash, always between two reports",
    (every) => {
      const report = simulate(modelRig(), every, every, 420);
      expectSmooth(report, `constant ${every} s`);
      for (const r of Object.values(report)) {
        expect(r.stepRatio).toBeLessThan(1.15);
        expect(r.notInterpolated).toBe(0);
      }
    },
    TIMEOUT_MS,
  );
});

describe("a tier change mid-stream (B-10)", () => {
  test.each(CHANGES)(
    "motion model, %i s to %i s: no jump and no flash",
    (from, to, afterS) => {
      expectSmooth(simulate(modelRig(), from, to, afterS), `${from} to ${to}`);
    },
    TIMEOUT_MS,
  );

  test.each(SHORT)(
    "live source, %i s to %i s: no jump and no flash",
    (from, to, afterS) => {
      expectSmooth(simulate(sourceRig(), from, to, afterS), `${from} to ${to}`);
    },
    TIMEOUT_MS,
  );

  test.each(SHORT)(
    "motion worker, %i s to %i s: no jump and no flash",
    (from, to, afterS) => {
      expectSmooth(simulate(workerRig(), from, to, afterS), `${from} to ${to}`);
    },
    TIMEOUT_MS,
  );

  test.each([
    [30, 60, 420],
    [60, 120, 600],
  ])(
    "a slower tier (%i s to %i s) does not leave the aircraft dead-reckoning",
    (from, to, afterS) => {
      // The delay has to grow fast enough to stay behind the newest report.
      const report = simulate(modelRig(), from, to, afterS);
      for (const r of Object.values(report)) expect(r.notInterpolated).toBe(0);
    },
    TIMEOUT_MS,
  );

  test("the draw delay arrives at the new tier's value", () => {
    for (const [from, to, afterS] of CHANGES) {
      const model = new MotionModel({ nextPollS: from });
      const f = syntheticFlight({
        lat: 10,
        lon: 10,
        heading: 90,
        speed: 220,
        legs: [],
      });
      const changeS = changeAt(from);
      let nextPoll = 0;
      for (let now = 0; now <= changeS + afterS; now += 0.5) {
        while (now >= nextPoll) {
          const interval = nextPoll >= changeS ? to : from;
          model.setNextPollS(interval);
          model.ingest("a", f.sample(Math.floor(nextPoll - AGE_S)), nextPoll);
          nextPoll += interval;
        }
        model.frame(now);
      }
      // Drawn exactly where the aircraft was `to + margin` seconds ago.
      const end = changeS + afterS;
      const [s] = model.frame(end);
      const truth = f.at(end - (to + 5));
      expect(angularDistance(s.pos, truth.pos) * EARTH_RADIUS_M).toBeLessThan(
        5,
      );
    }
  });

  test("the first response's interval applies at once: nothing is drawn yet", () => {
    const model = new MotionModel();
    model.draw(1000); // The renderer runs before the first response.
    model.setNextPollS(120);
    const f = syntheticFlight({
      lat: 10,
      lon: 10,
      heading: 90,
      speed: 220,
      legs: [],
    });
    model.ingest("a", f.sample(1000), 1001);
    model.frame(1001);
    const [s] = model.frame(1002);
    // 125 s behind at once, not on the way there from 35 s.
    const truth = f.at(1002 - 125);
    expect(angularDistance(s.pos, truth.pos) * EARTH_RADIUS_M).toBeLessThan(5);
  });
});
