import { test } from "vitest";
import assert from "node:assert/strict";
import {
  liveDelayS,
  modeFor,
  reduceMode,
  scrubs,
  SimSource,
  sourceFor,
  StubLiveSource,
  type Mode,
  type ModeAction,
} from "../src/data.ts";

const actions: ModeAction[] = [
  { type: "speed" },
  { type: "simulate" },
  { type: "live" },
];

test("a live source exposes no seek and no speed", () => {
  const live = new StubLiveSource();
  assert.deepEqual(live.capabilities, { seek: false, speed: false });
  assert.deepEqual(modeFor(live.capabilities), { kind: "live" });
  assert.ok(live.flights().length > 0);
});

test("the simulator starts in a scrubbable mode at 1×", () => {
  const mode = modeFor(new SimSource().capabilities);
  assert.deepEqual(mode, { kind: "sim", speed: 1 });
  assert.ok(scrubs(mode));
});

test("live data never enters a scrub state", () => {
  for (const capabilities of [
    { seek: false, speed: false },
    { seek: true, speed: false },
    { seek: false, speed: true },
  ]) {
    let mode: Mode = modeFor(capabilities);
    assert.equal(mode.kind, "live");
    // Every sequence of three actions keeps the mode live.
    for (const a of actions)
      for (const b of actions)
        for (const c of actions) {
          mode = modeFor(capabilities);
          for (const action of [a, b, c])
            mode = reduceMode(mode, capabilities, action);
          assert.deepEqual(mode, { kind: "live" });
          assert.equal(scrubs(mode), false);
        }
  }
});

test("the simulator cycles speeds and may switch to live", () => {
  const caps = new SimSource().capabilities;
  let mode = modeFor(caps);
  const speeds = [];
  for (let i = 0; i < 4; i++) {
    mode = reduceMode(mode, caps, { type: "speed" });
    assert.equal(mode.kind, "sim");
    speeds.push(mode.kind === "sim" && mode.speed);
  }
  assert.deepEqual(speeds, [10, 60, 600, 1]);
  assert.deepEqual(reduceMode(mode, caps, { type: "live" }), { kind: "live" });
});

test("the live render delay is the poll interval plus a margin", () => {
  assert.equal(liveDelayS({ pollS: 30, marginS: 5 }), 35);
  assert.equal(liveDelayS({ pollS: 10, marginS: 2 }), 12);
  assert.equal(
    new StubLiveSource({ pollS: 10, marginS: 2 }).renderDelayS(),
    12,
  );
});

test("the query string selects the dev-only stub live source", () => {
  assert.ok(sourceFor("") instanceof SimSource);
  assert.ok(sourceFor("?source=sim") instanceof SimSource);
  assert.ok(sourceFor("?source=unknown") instanceof SimSource);
  assert.ok(sourceFor("?source=stub-live") instanceof StubLiveSource);
});
