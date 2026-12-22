import { describe, expect, test } from "vitest";
import {
  FOCUS_AREA_SQ_DEG,
  areaSqDeg,
  contains,
  nextRequestBox,
  padBox,
} from "../src/data/live/coverage.ts";
import type { BBox } from "../src/domain/source.ts";

const europe: BBox = [-10, 35, 30, 60];

describe("padBox", () => {
  test("adds 20 % of each span on each side", () => {
    expect(padBox(europe)).toEqual([-18, 30, 38, 65]);
  });

  test("cuts the margin at the poles and the antimeridian", () => {
    expect(padBox([-180, 60, 180, 90])).toEqual([-180, 54, 180, 90]);
    expect(padBox([170, -10, 179, 0])).toEqual([168.2, -12, 180, 2]);
  });

  test("keeps at least 0.1° of margin for a tiny view", () => {
    const b = padBox([8.5, 50, 8.51, 50.01]);
    expect(b[0]).toBeCloseTo(8.4, 9);
    expect(b[3]).toBeCloseTo(50.11, 9);
  });

  test("a view that fits the 1-credit focus area keeps a box that fits it", () => {
    const view: BBox = [8, 49, 12, 53]; // 16 sq deg; 20 % margin would give 31
    const b = padBox(view);
    expect(areaSqDeg(b)).toBeCloseTo(FOCUS_AREA_SQ_DEG, 9);
    expect(contains(b, view)).toBe(true);
  });
});

describe("nextRequestBox", () => {
  test("keeps the same box while short pans stay inside it", () => {
    const first = nextRequestBox(null, europe);
    expect(first).toEqual(padBox(europe));
    const panned: BBox = [-12, 36, 28, 61];
    expect(nextRequestBox(first, panned)).toBe(first);
  });

  test("a view that leaves the box asks for a new one", () => {
    const first = nextRequestBox(null, europe)!;
    const airport: BBox = [-80, 35, -70, 45]; // flew to New York
    expect(nextRequestBox(first, airport)).toEqual(padBox(airport));
  });

  test("zooming in far asks for a tighter box; a little does not", () => {
    const first = nextRequestBox(null, europe)!;
    expect(nextRequestBox(first, [-5, 38, 25, 58])).toBe(first);
    const city: BBox = [8, 49.5, 9, 50.5];
    expect(nextRequestBox(first, city)).toEqual(padBox(city));
  });

  test("a view that shrinks into the 1-credit focus area gets a box that fits it", () => {
    const wide: BBox = [0, 40, 5, 45]; // 25 sq deg: just above the focus area
    const first = nextRequestBox(null, wide)!;
    expect(areaSqDeg(first)).toBeGreaterThan(2 * FOCUS_AREA_SQ_DEG);
    const next = nextRequestBox(first, [0.5, 40.5, 4.5, 44.5]);
    expect(next).not.toBe(first);
    expect(areaSqDeg(next)).toBeLessThanOrEqual(FOCUS_AREA_SQ_DEG + 1e-9);
  });

  test("the whole world in view asks for the world (null)", () => {
    expect(nextRequestBox(padBox(europe), null)).toBeNull();
    expect(nextRequestBox(null, null)).toBeNull();
  });
});
