// F-20: the comet tail behind the selected live aircraft (criteria 1 to 4).
import { describe, expect, test } from "vitest";
import {
  CometTail,
  TAIL_S,
  type TailVertex,
} from "../src/features/comet-tail/tail.ts";
import type { Position } from "../src/domain/flight.ts";

/** About 250 m/s eastward along the equator: 0.00225° of longitude a second. */
const DEG_PER_S = 0.00225;
const at = (t: number, extra: Partial<Position> = {}): Position => ({
  lon: t * DEG_PER_S,
  lat: 0,
  altitude: 35000,
  heading: 90,
  opacity: 1,
  phase: "interpolated",
  ...extra,
});

/** Draws frames every `dt` seconds from t0 to t1, both included. */
function fly(tail: CometTail, id: string, t0: number, t1: number, dt = 1 / 30) {
  const n = Math.round((t1 - t0) / dt);
  for (let i = 0; i <= n; i++) {
    const t = t0 + i * dt;
    tail.record(id, t, at(t));
  }
}

const all = (runs: readonly (readonly TailVertex[])[]) => runs.flat();

describe("comet tail: one aircraft, at most 60 s, ends at the aircraft (1)", () => {
  test("starts empty and grows with the drawn positions", () => {
    const tail = new CometTail();
    expect(tail.runs()).toEqual([]);
    tail.record("3c6444", 1000, at(1000));
    expect(tail.runs()).toEqual([]); // one point is no line
    fly(tail, "3c6444", 1000, 1010);
    const [run] = tail.runs();
    expect(tail.runs()).toHaveLength(1);
    expect(run[0].lon).toBeCloseTo(at(1000).lon, 9);
  });

  test("covers at most the last 60 s", () => {
    const tail = new CometTail();
    fly(tail, "3c6444", 1000, 1100);
    const runs = tail.runs();
    expect(runs).toHaveLength(1);
    const first = runs[0][0];
    // The oldest point is 60 s behind the aircraft, no older.
    expect(first.lon).toBeCloseTo(at(1100 - TAIL_S).lon, 6);
    expect(Math.min(...all(runs).map((v) => v.t))).toBeCloseTo(
      1100 - TAIL_S,
      6,
    );
  });

  test("ends exactly at the drawn aircraft and never ahead of it", () => {
    const tail = new CometTail();
    fly(tail, "3c6444", 1000, 1030);
    const drawn = at(1030.01);
    tail.record("3c6444", 1030.01, drawn);
    const run = tail.runs()[0];
    const end = run[run.length - 1];
    expect([end.lon, end.lat, end.altitude]).toEqual([
      drawn.lon,
      drawn.lat,
      drawn.altitude,
    ]);
    for (const v of run) expect(v.lon).toBeLessThanOrEqual(drawn.lon);
    for (const v of run) expect(v.t).toBeLessThanOrEqual(1030.01);
  });

  test("time running back (a new clock) starts again rather than run ahead", () => {
    const tail = new CometTail();
    fly(tail, "3c6444", 1000, 1020);
    tail.record("3c6444", 900, at(900));
    expect(tail.runs()).toEqual([]);
  });

  test("records only live positions: none for a simulated or scrubbed aircraft", () => {
    const tail = new CometTail();
    for (let t = 1000; t < 1010; t += 0.1)
      tail.record("sim", t, at(t, { phase: undefined }));
    expect(tail.runs()).toEqual([]);
  });

  test("keeps its memory bounded however high the frame rate", () => {
    const tail = new CometTail();
    fly(tail, "3c6444", 1000, 1200, 1 / 240);
    expect(all(tail.runs()).length).toBeLessThan(300);
  });
});

describe("comet tail: fades toward its oldest point (2)", () => {
  test("the fade is 1 at the aircraft, falls with age and is about 0 at 60 s", () => {
    const tail = new CometTail();
    fly(tail, "3c6444", 1000, 1100);
    const run = tail.runs()[0];
    expect(run[run.length - 1].fade).toBe(1);
    expect(run[0].fade).toBeCloseTo(0, 6);
    for (let i = 1; i < run.length; i++)
      expect(run[i].fade).toBeGreaterThanOrEqual(run[i - 1].fade);
  });
});

describe("comet tail: selection (3)", () => {
  test("deselecting clears it at once", () => {
    const tail = new CometTail();
    fly(tail, "3c6444", 1000, 1020);
    tail.record(undefined, 1020.03, undefined);
    expect(tail.runs()).toEqual([]);
  });

  test("selecting another aircraft starts a new, empty tail", () => {
    const tail = new CometTail();
    fly(tail, "3c6444", 1000, 1020);
    tail.record("4ca1b2", 1020.03, at(1020.03, { lat: 10 }));
    expect(tail.runs()).toEqual([]);
    fly(tail, "4ca1b2", 1020.06, 1025);
    expect(all(tail.runs()).every((v) => v.lat === 0)).toBe(true);
    expect(all(tail.runs()).every((v) => v.t >= 1020.06)).toBe(true);
  });

  test("the aircraft leaving the feed (drawn with opacity 0) clears it", () => {
    const tail = new CometTail();
    fly(tail, "3c6444", 1000, 1020);
    tail.record("3c6444", 1020.03, at(1020.03, { opacity: 0 }));
    expect(tail.runs()).toEqual([]);
    tail.record("3c6444", 1020.06, at(1020.06));
    expect(tail.runs()).toEqual([]);
  });
});

describe("comet tail: no line across a gap (4)", () => {
  const maxStepDeg = (runs: readonly (readonly TailVertex[])[]) =>
    Math.max(
      0,
      ...runs.flatMap((run) =>
        run.slice(1).map((v, i) => Math.abs(v.lon - run[i].lon)),
      ),
    );

  test("a sleep/resume pause (B-4) breaks it", () => {
    const tail = new CometTail();
    fly(tail, "3c6444", 1000, 1020);
    // No frame for 30 s: the tab was hidden or the device slept.
    fly(tail, "3c6444", 1050, 1060);
    const runs = tail.runs();
    expect(runs).toHaveLength(2);
    expect(runs[0][runs[0].length - 1].t).toBeCloseTo(1020, 6);
    expect(runs[1][0].t).toBeCloseTo(1050, 6);
  });

  test("a long pause leaves only the new run", () => {
    const tail = new CometTail();
    fly(tail, "3c6444", 1000, 1020);
    fly(tail, "3c6444", 1320, 1330);
    expect(tail.runs()).toHaveLength(1);
    expect(tail.runs()[0][0].t).toBeCloseTo(1320, 6);
  });

  test("a jump in the drawn position (a data gap ended) breaks it", () => {
    const tail = new CometTail();
    fly(tail, "3c6444", 1000, 1020);
    // The next report puts the aircraft 5 km off in one frame.
    for (let t = 1020 + 1 / 30; t < 1030; t += 1 / 30)
      tail.record("3c6444", t, at(t, { lat: 0.045 }));
    const runs = tail.runs();
    expect(runs).toHaveLength(2);
    expect(maxStepDeg(runs)).toBeLessThan(0.001);
    expect(runs[1].every((v) => v.lat === 0.045)).toBe(true);
  });

  test("a stale aircraft (signal lost, held in place) breaks it", () => {
    const tail = new CometTail();
    fly(tail, "3c6444", 1000, 1020);
    for (let t = 1020 + 1 / 30; t < 1025; t += 1 / 30)
      tail.record("3c6444", t, at(1020, { phase: "stale" }));
    // Reports again, from where the model now draws it.
    fly(tail, "3c6444", 1025, 1030);
    const runs = tail.runs();
    expect(runs).toHaveLength(2);
    expect(runs[0][runs[0].length - 1].t).toBeLessThanOrEqual(1020 + 1e-6);
    expect(runs[1][0].t).toBeGreaterThanOrEqual(1025 - 1e-6);
  });

  test("crossing the antimeridian is movement, not a jump", () => {
    const tail = new CometTail();
    for (let i = 0; i <= 300; i++) {
      const t = 1000 + i / 30;
      const lon = 179.99 + (t - 1000) * DEG_PER_S;
      tail.record("3c6444", t, at(t, { lon: lon > 180 ? lon - 360 : lon }));
    }
    expect(tail.runs()).toHaveLength(1);
  });
});
