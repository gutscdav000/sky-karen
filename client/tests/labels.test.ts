import { expect, test } from "vitest";
import {
  LabelPlacer,
  type LabelItem,
} from "../src/rendering/aircraft/labels.ts";

const WIDTH = 402;
const plane = (id: string, x: number, y: number): LabelItem => ({
  id,
  x,
  y,
  half: 20,
  width: 50,
  height: 24,
});
const ids = (items: LabelItem[], placer: LabelPlacer, selected = -1) =>
  placer
    .place(items, selected, WIDTH)
    .map((s) => items[s.index].id)
    .sort();

test("aircraft with room around them all get a tag on the right", () => {
  const items = [plane("a", 60, 100), plane("b", 60, 200)];
  const spots = new LabelPlacer().place(items, -1, WIDTH);
  expect(spots.map((s) => [s.index, s.left > 60])).toEqual([
    [0, true],
    [1, true],
  ]);
});

test("tags cover no other tag and no other aircraft in dense traffic", () => {
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const items = Array.from({ length: 60 }, (_, i) =>
    plane("p" + i, random() * WIDTH, random() * 700),
  );
  const spots = new LabelPlacer().place(items, -1, WIDTH);
  expect(spots.length).toBeGreaterThan(3);
  expect(spots.length).toBeLessThan(30);
  for (const s of spots) {
    expect(s.left).toBeGreaterThanOrEqual(0);
    expect(s.left + 50).toBeLessThanOrEqual(WIDTH);
    for (const o of spots)
      if (o !== s)
        expect(
          Math.abs(o.left - s.left) >= 50 || Math.abs(o.top - s.top) >= 24,
        ).toBe(true);
    items.forEach((p, i) => {
      if (i === s.index) return;
      const over =
        p.x > s.left && p.x < s.left + 50 && p.y > s.top && p.y < s.top + 24;
      expect(over).toBe(false);
    });
  }
});

test("a tag moves to the left at the right edge or beside another aircraft", () => {
  const left = (items: LabelItem[]) =>
    new LabelPlacer().place(items, -1, WIDTH).find((s) => s.index === 0)!.left;
  expect(left([plane("a", 380, 100)])).toBeLessThan(380);
  expect(left([plane("a", 200, 100), plane("b", 250, 100)])).toBeLessThan(200);
});

test("the selected aircraft always gets its tag, and first", () => {
  const items = Array.from({ length: 9 }, (_, i) =>
    plane("p" + i, 180 + (i % 3) * 20, 180 + Math.floor(i / 3) * 20),
  );
  expect(new LabelPlacer().place(items, 4, WIDTH)[0].index).toBe(4);
});

test("a shown tag stays where a new one would not appear", () => {
  // Blocked on the left by the screen edge, so only the right side counts.
  const items = (y: number) => [plane("a", 20, 100), plane("b", 20, y)];
  const near = 130; // The tags are 6 px apart: less than the clearance.
  expect(ids(items(near), new LabelPlacer())).toEqual(["a"]);
  const placer = new LabelPlacer();
  expect(ids(items(200), placer)).toEqual(["a", "b"]);
  expect(ids(items(near), placer)).toEqual(["a", "b"]);
  expect(ids(items(110), placer)).toHaveLength(1);
});
