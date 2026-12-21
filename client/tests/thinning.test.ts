import { expect, test } from "vitest";
import assert from "node:assert/strict";
import {
  Thinning,
  rankOf,
  tileCorner,
  tileKey,
  tileLevels,
} from "../src/rendering/aircraft/thinning.ts";

const item = (id: string) => ({ icao24: id });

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

test("thinning keeps the lowest ranks up to each tile's capacity", () => {
  const thin = new Thinning();
  const list = Array.from({ length: 1000 }, (_, i) => item(`x${i}`));
  // Everything in one tile, which has room for 100 cells.
  const lonLat = new Float64Array(2000).fill(1);
  thin.tiles(list.length, lonLat, 40, 10, () => 100 * 100);
  const kept = list.filter((f, i) => thin.keep(i, f));
  // RANK_DENSITY of 100, give or take the randomness of the ranks.
  expect(kept.length).toBeGreaterThan(30);
  expect(kept.length).toBeLessThan(70);
  // The same ranks win in the next frame.
  thin.tiles(list.length, lonLat, 40, 10, () => 100 * 100);
  assert.deepEqual(
    list.filter((f, i) => thin.keep(i, f)),
    kept,
  );
});
