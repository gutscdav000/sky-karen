import { test } from "vitest";
import assert from "node:assert/strict";
import {
  CAP_ABOVE_MS,
  CAPPED_GAP_MS,
  FramePacer,
  UNCAP_BELOW_MS,
  WINDOW_FRAMES,
  rateMode,
} from "../src/rendering/frame-pacer.ts";

/** A pacer whose frames cost what the test says. */
function pacer(mode: "auto" | "30" | "60" = "auto") {
  let now = 0;
  const p = new FramePacer(mode, () => now);
  /** Draws `n` frames of `cost` ms; one frame of `slow` ms every `every`. */
  const frames = (n: number, cost: number, slow = cost, every = 0) => {
    for (let i = 0; i < n; i++) {
      p.begin();
      now += every && (i + 1) % every === 0 ? slow : cost;
      p.end();
    }
  };
  return { p, frames };
}

test("the URL picks the mode", () => {
  assert.equal(rateMode(""), "auto");
  assert.equal(rateMode("?fps=30"), "30");
  assert.equal(rateMode("?bench=1&fps=60"), "60");
  assert.equal(rateMode("?fps=45"), "auto");
});

test("frames inside the budget draw at up to 60 fps", () => {
  const { p, frames } = pacer();
  frames(3 * WINDOW_FRAMES, CAP_ABOVE_MS / 2);
  assert.equal(p.rate.capped, false);
  assert.ok(p.due(16.7, 0));
  // A 120 Hz display: skip every second animation frame.
  assert.equal(p.due(8.3, 0), false);
});

test("a window over budget caps the loop to 30 fps", () => {
  const { p, frames } = pacer();
  frames(WINDOW_FRAMES, CAP_ABOVE_MS * 1.2);
  assert.equal(p.rate.capped, true);
  assert.equal(p.due(16.7, 0), false);
  assert.ok(p.due(CAPPED_GAP_MS, 0));
});

test("the p95 decides: a few slow frames do not cap, many do", () => {
  const few = pacer();
  few.frames(WINDOW_FRAMES, 2, 40, 30); // 2 of 60 are slow
  assert.equal(few.p.rate.capped, false);
  const many = pacer();
  many.frames(WINDOW_FRAMES, 2, 40, 10); // 6 of 60 are slow
  assert.equal(many.p.rate.capped, true);
});

test("hysteresis: it uncaps only below the lower threshold", () => {
  const { p, frames } = pacer();
  frames(WINDOW_FRAMES, CAP_ABOVE_MS * 1.5);
  assert.equal(p.rate.capped, true);
  const between = (CAP_ABOVE_MS + UNCAP_BELOW_MS) / 2;
  frames(2 * WINDOW_FRAMES, between);
  assert.equal(p.rate.capped, true, "between the thresholds it stays capped");
  frames(WINDOW_FRAMES, UNCAP_BELOW_MS * 0.8);
  assert.equal(p.rate.capped, false);
  frames(2 * WINDOW_FRAMES, between);
  assert.equal(p.rate.capped, false, "between the thresholds it stays full");
});

test("it decides once per window, not on every frame", () => {
  const { p, frames } = pacer();
  frames(WINDOW_FRAMES - 1, CAP_ABOVE_MS * 2);
  assert.equal(p.rate.capped, false);
  frames(1, CAP_ABOVE_MS * 2);
  assert.equal(p.rate.capped, true);
});

test("?fps=30 always caps and ?fps=60 never does", () => {
  const slow = pacer("60");
  slow.frames(2 * WINDOW_FRAMES, 30);
  assert.equal(slow.p.rate.capped, false);
  assert.ok(slow.p.due(16.7, 0));
  const fast = pacer("30");
  fast.frames(2 * WINDOW_FRAMES, 1);
  assert.equal(fast.p.rate.capped, true);
  assert.equal(fast.p.due(16.7, 0), false);
});
