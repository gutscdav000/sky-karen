import { expect, test } from "vitest";
import {
  boxAround,
  MAX_BOX_HALF_DEG,
  visibleHalfAngle,
} from "../src/rendering/camera/view-box.ts";

const deg = Math.PI / 180;

test("visibleHalfAngle grows with range and stops at the horizon", () => {
  const near = visibleHalfAngle(0.01, 21 * deg);
  const far = visibleHalfAngle(0.5, 21 * deg);
  expect(near).toBeGreaterThan(0);
  expect(near).toBeLessThan(far);
  // From 2 Earth radii up, a wide field of view sees to the horizon.
  expect(visibleHalfAngle(2, 60 * deg)).toBeCloseTo(Math.acos(1 / 3), 9);
  // Small angles: about range * tan(fov).
  expect(visibleHalfAngle(0.001, 10 * deg)).toBeCloseTo(
    0.001 * Math.tan(10 * deg),
    5,
  );
});

test("boxAround: a box, the world when too large, none across the antimeridian", () => {
  const [w0, s0, e0, n0] = boxAround(8.5, 0, 2)!;
  expect([s0, n0]).toEqual([-2, 2]);
  expect(w0).toBeCloseTo(8.5 - 2 / Math.cos(2 * deg), 9);
  expect(e0).toBeCloseTo(8.5 + 2 / Math.cos(2 * deg), 9);
  const [w, s, e, n] = boxAround(8.5, 60, 2)!;
  expect([s, n]).toEqual([58, 62]);
  expect(e - w).toBeGreaterThan(4); // wider in longitude at high latitude
  expect(boxAround(0, 0, MAX_BOX_HALF_DEG + 1)).toBeNull();
  expect(boxAround(179, 0, 2)).toBeNull();
  expect(boxAround(0, 89.5, 2)).toEqual([-180, 87.5, 180, 90]);
  expect(boxAround(360 + 8.5, 0, 2)![0]).toBeCloseTo(w0, 9);
});
