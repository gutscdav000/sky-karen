import { describe, expect, test } from "vitest";
import {
  FOCUS_AREA_SQ_DEG,
  MIN_SPAN_DEG,
  areaSqDeg,
  contains,
  nextRequestBox,
  padBox,
} from "../src/data/live/coverage.ts";
import { formatBBox } from "../src/data/live/poller.ts";
import type { BBox } from "../src/domain/source.ts";
import { boxAround } from "../src/rendering/camera/view-box.ts";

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

describe("padBox minimum span", () => {
  test("a thin strip across every longitude keeps 0.02° of latitude", () => {
    // What the camera's view box is within 1° of a pole at deep zoom.
    const b = padBox([-180, 89.4995, 180, 89.5005]);
    expect(b[3] - b[1]).toBeCloseTo(MIN_SPAN_DEG, 9);
    expect((b[1] + b[3]) / 2).toBeCloseTo(89.5, 9);
    expect(areaSqDeg(b)).toBeLessThanOrEqual(FOCUS_AREA_SQ_DEG);
  });

  test("at a limit the box moves inwards instead of crossing it", () => {
    const b = padBox([-180, 89.9999, 180, 90]);
    expect(b[3]).toBe(90);
    expect(b[1]).toBeCloseTo(90 - MIN_SPAN_DEG, 9);
    const c = padBox([-180, -90, 180, -89.9999]);
    expect(c[1]).toBe(-90);
    expect(c[3]).toBeCloseTo(-90 + MIN_SPAN_DEG, 9);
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

// B-3: the request box must survive the two-decimal `bbox` format. The
// server answers 400 when west = east or south = north after rounding.
describe("the request box of a deep-zoom view, as sent (B-3)", () => {
  /** The `bbox` query value for `view`, read back as numbers. */
  const sent = (view: BBox, requested: BBox | null = null) =>
    formatBBox(nextRequestBox(requested, view)!)
      .split(",")
      .map(Number);

  function expectValid(view: BBox, requested: BBox | null = null) {
    const [w, s, e, n] = sent(view, requested);
    const label = `view ${view.join(",")} sent as ${[w, s, e, n].join(",")}`;
    expect(w, label).toBeLessThan(e);
    expect(s, label).toBeLessThan(n);
    expect(w, label).toBeGreaterThanOrEqual(-180);
    expect(e, label).toBeLessThanOrEqual(180);
    expect(s, label).toBeGreaterThanOrEqual(-90);
    expect(n, label).toBeLessThanOrEqual(90);
  }

  const sizes = [0.001, 0.0001, 0.000001, 0];

  test.each(sizes)("a %f° square view, equator to high latitude", (d) => {
    for (const lat of [0, -0.0005, 45.123, 60, 82, -82])
      for (const lon of [0, 8.5049, -122.4, 179.5, -179.5])
        expectValid([lon, lat, lon + d, lat + d]);
  });

  test.each(sizes)("a %f° square view touching ±180 and ±90", (d) => {
    expectValid([180 - d, 10, 180, 10 + d]);
    expectValid([-180, 10, -180 + d, 10 + d]);
    expectValid([10, 90 - d, 10 + d, 90]);
    expectValid([10, -90, 10 + d, -90 + d]);
    expectValid([180 - d, 90 - d, 180, 90]);
    expectValid([-180, -90, -180 + d, -90 + d]);
  });

  test.each([0.0005, 0.00005, 0.0000005])(
    "the camera's view box of half-width %f°, up to the poles",
    (half) => {
      // Within 1° of a pole `boxAround` spans every longitude.
      for (const lat of [0, 60, 82, 88.5, 89, 89.9, 90, -89.9, -90]) {
        const view = boxAround(8.5, lat, half);
        expect(view).not.toBeNull();
        expectValid(view!);
      }
    },
  );

  test("zooming in from a wider box keeps a valid box", () => {
    for (const lat of [0, 60, 89.9]) {
      const wide = nextRequestBox(null, boxAround(8.5, lat, 2)!);
      expectValid(boxAround(8.5, lat, 0.0005)!, wide);
    }
  });
});
