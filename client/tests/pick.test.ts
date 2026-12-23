import { expect, test } from "vitest";
import { pick, type Hit } from "../src/rendering/basemap/pick.ts";

const hit = (
  value: string,
  x: number,
  y: number,
  radius = 20,
): Hit<string> => ({
  x,
  y,
  radius,
  value,
});

test("pick returns the nearest of the targets that contain the tap", () => {
  // Both radii contain (10, 0); the farther one is drawn first.
  const hits = [hit("far", -5, 0), hit("near", 12, 0)];
  expect(pick(hits, 10, 0)).toBe("near");
  expect(pick([...hits].reverse(), 10, 0)).toBe("near");
});

test("pick ignores a nearer target whose radius does not contain the tap", () => {
  // "small" is 6 px away but only 5 px wide; "big" is 30 px away, 40 px wide.
  const hits = [hit("small", 6, 0, 5), hit("big", 30, 0, 40)];
  expect(pick(hits, 0, 0)).toBe("big");
});

test("pick returns the only target that contains the tap", () => {
  expect(pick([hit("only", 100, 100)], 110, 105)).toBe("only");
});

test("pick returns nothing when no target contains the tap", () => {
  expect(pick([], 0, 0)).toBeUndefined();
  expect(pick([hit("a", 0, 0), hit("b", 100, 0)], 50, 0)).toBeUndefined();
  // The edge of the radius is outside it.
  expect(pick([hit("edge", 20, 0)], 0, 0)).toBeUndefined();
});

test("pick keeps the first target on an exact tie", () => {
  // Both are exactly 10 px from the tap: list (draw) order decides.
  expect(pick([hit("first", -10, 0), hit("second", 10, 0)], 0, 0)).toBe(
    "first",
  );
  expect(pick([hit("second", 10, 0), hit("first", -10, 0)], 0, 0)).toBe(
    "second",
  );
});
