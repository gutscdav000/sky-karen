import { expect, test } from "vitest";
import assert from "node:assert/strict";
import {
  ScreenCells,
  StickyCells,
} from "../src/rendering/aircraft/thinning.ts";

/** One frame: keep the first item per cell in sticky order. */
function frame(
  sticky: StickyCells<string>,
  items: string[],
  cellOf: (item: string) => number,
) {
  const cells = new Set<number>();
  const shown: string[] = [];
  const order = sticky.begin(items);
  for (let k = 0; k < items.length; k++) {
    const item = items[order[k]];
    const cell = cellOf(item);
    if (cells.has(cell)) continue;
    cells.add(cell);
    sticky.show(item);
    shown.push(item);
  }
  return shown.sort();
}

const indices = (order: Int32Array, n: number) => [...order.subarray(0, n)];

test("the first frame keeps list order", () => {
  const sticky = new StickyCells<string>();
  assert.deepEqual(indices(sticky.begin(["a", "b", "c"]), 3), [0, 1, 2]);
});

test("items shown last frame come first, each group in list order", () => {
  const sticky = new StickyCells<string>();
  const list = ["a", "b", "c", "d"];
  sticky.begin(list);
  sticky.show("d");
  sticky.show("b");
  assert.deepEqual(indices(sticky.begin(list), 4), [1, 3, 0, 2]);
  // Only the last frame counts.
  assert.deepEqual(indices(sticky.begin(list), 4), [0, 1, 2, 3]);
});

test("`first` leads, and only the first n items are ordered", () => {
  const sticky = new StickyCells<string>();
  const list = ["a", "b", "c", "d", "e"];
  sticky.begin(list);
  sticky.show("a");
  assert.deepEqual(indices(sticky.begin(list, 4, "c"), 4), [2, 0, 1, 3]);
});

test("a moving grid does not swap which item a crowded cell shows", () => {
  // Points on a line, two per 10-unit cell; the grid shifts each frame.
  const at: Record<string, number> = { a: 1, b: 6, c: 11, d: 16, e: 21 };
  const items = Object.keys(at);
  const sticky = new StickyCells<string>();
  const first = frame(sticky, items, (k) => Math.floor(at[k] / 10));
  assert.deepEqual(first, ["a", "c", "e"]);
  for (let shift = 1; shift < 10; shift++) {
    const now = frame(sticky, items, (k) => Math.floor((at[k] + shift) / 10));
    // The first-frame winners stay; extra items may appear in freed cells.
    for (const k of first) assert.ok(now.includes(k), `${k} at shift ${shift}`);
  }
});

test("without stickiness the same grid motion swaps items", () => {
  // Guards the test above: plain list order does flicker here.
  const at: Record<string, number> = { a: 1, b: 6, c: 11, d: 16, e: 21 };
  const items = Object.keys(at);
  const plain = (shift: number) => {
    const cells = new Set<number>();
    return items.filter((k) => {
      const cell = Math.floor((at[k] + shift) / 10);
      if (cells.has(cell)) return false;
      cells.add(cell);
      return true;
    });
  };
  assert.notDeepEqual(plain(0), plain(5));
});

test("items that leave the screen are forgotten", () => {
  const sticky = new StickyCells<number>();
  const many = Array.from({ length: 200 }, (_, i) => i);
  sticky.begin(many);
  for (const i of many) sticky.show(i);
  sticky.begin(many);
  sticky.show(0);
  expect(sticky.remembered).toBe(200);
  // Only one item was shown last frame, so the next frame forgets the rest.
  sticky.begin(many);
  expect(sticky.remembered).toBeLessThan(200);
});

test("a shown item keeps a quarter cell; a new item needs the whole cell", () => {
  const cells = new ScreenCells();
  cells.reset(8);
  // Two shown items that a border brought into one 10 px cell both stay.
  expect(cells.claim(1, 1, 10, true)).toBe(true);
  expect(cells.claim(8, 1, 10, true)).toBe(true);
  // A third in a taken quarter goes.
  expect(cells.claim(9, 2, 10, true)).toBe(false);
  // A new item may not join the cell, even in a free quarter.
  expect(cells.claim(2, 8, 10, false)).toBe(false);
  // A new item in a free cell claims it, and blocks shown items in its quarter.
  expect(cells.claim(15, 15, 10, false)).toBe(true);
  expect(cells.claim(16, 16, 10, true)).toBe(false);
  expect(cells.claim(11, 18, 10, true)).toBe(true);
  // Negative screen positions (off the left or top edge) work too.
  expect(cells.claim(-3, -3, 10, false)).toBe(true);
  expect(cells.claim(-4, -4, 10, false)).toBe(false);
});
