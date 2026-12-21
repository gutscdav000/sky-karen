import { expect, test } from "vitest";
import assert from "node:assert/strict";
import {
  SETTLE_MS,
  Thinning,
  rankOf,
  thinMode,
  tileCorner,
  tileKey,
  tileLevels,
} from "../src/rendering/aircraft/thinning.ts";

const item = (id: string) => ({ icao24: id });

test("?thin= picks the rule; anything else means cells", () => {
  assert.equal(thinMode(""), "cells");
  assert.equal(thinMode("?thin=rank"), "rank");
  assert.equal(thinMode("?source=live&thin=freeze"), "freeze");
  assert.equal(thinMode("?thin=sticky"), "cells");
});

test("a rank is fixed per address and spread over [0, 1)", () => {
  assert.equal(rankOf("4ca1fa"), rankOf("4ca1fa"));
  const ranks = Array.from({ length: 4000 }, (_, i) =>
    rankOf((0x400000 + i).toString(16)),
  );
  for (const r of ranks) assert.ok(r >= 0 && r < 1);
  const low = ranks.filter((r) => r < 0.25).length;
  assert.ok(low > 800 && low < 1200, `${low} of 4000 below 0.25`);
});

test("tile keys round-trip to their corners, across the antimeridian", () => {
  for (const [lon, lat, d] of [
    [11.3, 48.1, 0.5],
    [-179.99, -89.99, 1 / 64],
    [180, 90, 4],
    [-0.01, 0.01, 2],
  ]) {
    const [west, south] = tileCorner(tileKey(lon, lat, d), d);
    const east = ((lon + 540) % 360) - 180;
    assert.ok(east >= west - 1e-9 && east < west + d + 1e-9, `${lon}`);
    assert.ok(lat >= south - 1e-9 && lat <= south + d + 1e-9, `${lat}`);
  }
});

test("tile levels change smoothly with zoom", () => {
  // Just below and above a power of two, the blend is the same tiling.
  const below = tileLevels(40 - 1e-9, 10);
  const above = tileLevels(40 + 1e-9, 10);
  assert.equal(below.coarse, 2);
  assert.ok(below.weight < 1e-6);
  assert.equal(above.fine, 0.5);
  assert.ok(above.weight > 1 - 1e-6);
});

test("cells keeps the first item of each cell in list order", () => {
  const thin = new Thinning("cells");
  const list = ["a", "b", "c"].map(item);
  const order = thin.begin(list, 3, [0]);
  assert.deepEqual([...order.subarray(0, 3)], [0, 1, 2]);
  assert.equal(thin.keep(0, 0, list[0], 1, 1, 10), true);
  assert.equal(thin.keep(1, 1, list[1], 9, 9, 10), false);
  assert.equal(thin.keep(2, 2, list[2], -1, 1, 10), true);
});

test("`first` leads and is kept, and takes its cell", () => {
  const thin = new Thinning("cells");
  const list = ["a", "b", "c"].map(item);
  const order = thin.begin(list, 3, [0], list[2]);
  assert.deepEqual([...order.subarray(0, 3)], [2, 0, 1]);
  assert.equal(thin.keep(0, 2, list[2], 5, 5, 10), true);
  assert.equal(thin.keep(1, 0, list[0], 6, 6, 10), false);
});

test("rank keeps the lowest ranks up to each tile's capacity", () => {
  const thin = new Thinning("rank");
  const list = Array.from({ length: 1000 }, (_, i) => item(`x${i}`));
  thin.begin(list, list.length, [0]);
  // Everything in one 4° tile, which has room for 100 cells.
  const lonLat = new Float64Array(2000).fill(1);
  thin.rankTiles(list.length, lonLat, 40, 10, () => 100 * 100);
  const kept = list.filter((f, i) => thin.keep(i, i, f, 0, 0, 10));
  // RANK_DENSITY of 100, give or take the randomness of the ranks.
  expect(kept.length).toBeGreaterThan(30);
  expect(kept.length).toBeLessThan(70);
  // The same ranks win in the next frame.
  thin.begin(list, list.length, [1]);
  thin.rankTiles(list.length, lonLat, 40, 10, () => 100 * 100);
  assert.deepEqual(
    list.filter((f, i) => thin.keep(i, i, f, 0, 0, 10)),
    kept,
  );
});

test("freeze holds last frame's items while moving, then thins", () => {
  let now = 0;
  const thin = new Thinning<{ icao24: string }>("freeze", () => now);
  const list = ["a", "b", "c"].map(item);
  const frame = (camera: number, xs: number[]) => {
    const order = thin.begin(list, 3, [camera]);
    const shown: string[] = [];
    for (let k = 0; k < 3; k++) {
      const i = order[k];
      if (!thin.keep(k, i, list[i], xs[i], 0, 10)) continue;
      thin.show(list[i]);
      shown.push(list[i].icao24);
    }
    return shown.sort();
  };
  // The first frame thins as cells: b shares a's cell.
  assert.deepEqual(frame(0, [1, 5, 25]), ["a", "c"]);
  // Moving: b gets a cell of its own but stays hidden; a and c stay even
  // when they meet in one cell.
  now += 16;
  assert.deepEqual(frame(1, [1, 15, 2]), ["a", "c"]);
  // At rest: cells again, last frame's items first, so c keeps the cell.
  now += SETTLE_MS;
  assert.deepEqual(frame(1, [1, 15, 2]), ["a", "b"].sort());
});

test("freeze forgets items that left the screen", () => {
  let now = 0;
  const thin = new Thinning<{ icao24: string }>("freeze", () => now);
  const many = Array.from({ length: 200 }, (_, i) => item(`${i}`));
  thin.begin(many, 200, [0]);
  for (const f of many) thin.show(f);
  thin.begin(many, 200, [0]);
  thin.show(many[0]);
  expect(thin.remembered).toBe(200);
  // Only one item was shown last frame, so the next frame forgets the rest.
  thin.begin(many, 200, [0]);
  expect(thin.remembered).toBeLessThan(200);
});
