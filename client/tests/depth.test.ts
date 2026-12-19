import { test } from "vitest";
import assert from "node:assert/strict";
import { aboveGround } from "../src/rendering/basemap/depth.ts";

const ground = { x: 400, y: 300 };
const matrix = new Float64Array(16);
matrix[9] = 1;
matrix[11] = -0.5;
const lift = (height: number, w = 1) =>
  aboveGround(ground, height, w, matrix, 800, 600);
test("ground, underground and behind-camera points stay anchored", () => {
  assert.deepEqual(lift(0), ground);
  assert.deepEqual(lift(-10), ground);
  assert.deepEqual(lift(2, -1), ground);
});
test("tilt separates aircraft in altitude order without crossing the camera", () => {
  assert.equal(lift(1).x, ground.x);
  assert.ok(lift(0.1).y < ground.y);
  assert.ok(lift(1).y < lift(0.1).y);
  assert.ok(lift(1, 2).y > lift(1).y);
  assert.ok(lift(1e7).y >= ground.y - 600 * 0.24);
});
