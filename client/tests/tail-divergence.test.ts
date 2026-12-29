// Spike: why the comet tail (F-20) and the line behind the aircraft diverge.
// A deterministic flight goes through the app's own motion model, tail and
// route line; see tail-divergence.ts. These tests describe today's behaviour:
// a fix for the stale join must turn the "stale snapshot" tests round.
import { describe, expect, test } from "vitest";
import { measure, STRAIGHT, TURN } from "./tail-divergence.ts";

describe("comet tail against the history line, one position source", () => {
  test("straight flight: no visible mismatch, however old the snapshot", () => {
    for (const snapshotAgeS of [35, 120, 300])
      expect(
        measure({ flight: STRAIGHT, snapshotAgeS }).tailToLineM,
      ).toBeLessThan(20);
  });

  test("a turn after the snapshot: the straight join misses it by kilometres", () => {
    const m = measure({ flight: TURN, snapshotAgeS: 240 });
    expect(m.tailToLineM).toBeGreaterThan(1000);
    // The tail is near the flown path; the join is what cuts the corner.
    expect(m.tailToTruthM).toBeLessThan(m.tailToLineM / 5);
  });

  test("the same turn inside the snapshot: at least five times closer", () => {
    const stale = measure({ flight: TURN, snapshotAgeS: 240 });
    const fresh = measure({ flight: TURN, snapshotAgeS: 0 });
    expect(fresh.tailToLineM).toBeLessThan(stale.tailToLineM / 5);
  });

  test("a new snapshot ends ahead of the aircraft, which is drawn 35 s late", () => {
    const m = measure({ flight: STRAIGHT, snapshotAgeS: 0 });
    expect(m.snapshotLeadS).toBeGreaterThan(0);
    expect(m.snapshotLeadS).toBeLessThanOrEqual(35);
  });
});

describe("other causes, each alone", () => {
  test("missed polls in a turn: the tail keeps the wrong dead reckoning", () => {
    const whole = measure({ flight: TURN, snapshotAgeS: 0 });
    const gap = measure({ flight: TURN, snapshotAgeS: 0, gapS: [535, 595] });
    expect(gap.tailToTruthM).toBeGreaterThan(whole.tailToTruthM * 3);
  });

  test("a clock difference between providers moves points along a straight track, not off it", () => {
    const m = measure({ flight: STRAIGHT, snapshotAgeS: 0, historySkewS: 5 });
    expect(m.timeAlignedM).toBeGreaterThan(600);
    expect(m.tailToLineM).toBeLessThan(20);
  });
});

describe("feasibility of a fix without a request", () => {
  test("positions drawn since the snapshot start within 150 m of the history", () => {
    // The snapshot arrives before, in and after the turn.
    const seams = [60, 45, 35, 25, 15, 5].map(
      (snapshotAgeS) => measure({ flight: TURN, snapshotAgeS }).seamM,
    );
    expect(Math.max(...seams)).toBeGreaterThan(10);
    expect(Math.max(...seams)).toBeLessThan(150);
  });
});
