// Golden motion test: a deterministic synthetic fleet, fed through MotionModel
// at fixed times, must draw what the committed fixture recorded, within 1 m.
// Performance work on src/motion/ relies on it: it must not change motion.
// The WebAssembly kernel (`?motion=wasm`, server/motion-kernel) is held to
// the same fixture; `npm test` builds it first (`pretest`).
//
// The fixture holds both the input (every ingest) and the output (draw states
// at fixed times), so a change to the benchmark fleet does not change it.
// Regenerate it only when motion is meant to change:
//
//   UPDATE_GOLDEN=1 npx vitest run tests/motion-golden.test.ts
//
// and say why in the pull request.
import { readFileSync, writeFileSync } from "node:fs";
import { expect, test } from "vitest";
import { MotionModel, type MotionSample } from "../src/motion/index.ts";
import {
  instantiateKernel,
  WasmMotionModel,
} from "../src/motion/wasm/kernel.ts";
import { SyntheticFleet } from "../src/bench/fleet.ts";

const FIXTURE = new URL("./fixtures/motion-golden.json", import.meta.url);
const KERNEL = new URL(
  "../src/motion/wasm/motion_kernel.wasm",
  import.meta.url,
);
const T0 = 1_800_000_000;
const POLL_S = 30;
const DURATION_S = 420;
const FRAME_S = 0.5;
/** Every RECORD-th frame is recorded, and every frame right after an ingest. */
const RECORD = 16;
const LATENCY_S = 0.3;

/** [serverNow, id, t, lat, lon, alt, gs, trk, vr] */
type Ingest = [
  number,
  string,
  number,
  number,
  number,
  number | null,
  number | null,
  number | null,
  number | null,
];
/** [id, lat, lon, alt, heading, speed, vr, opacity, phase, ghost opacity] */
type Drawn = [
  string,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  string,
  number | null,
];
interface Golden {
  note: string;
  nextPollS: number;
  ingests: Ingest[];
  frames: { serverNow: number; states: Drawn[] }[];
}

/** The input: 24 fleet aircraft and hand-made edge cases, in time order. */
function scenario(): Ingest[] {
  const fleet = new SyntheticFleet(7);
  const out: Ingest[] = [];
  const last = new Map<string, number>();
  for (let k = 0; k * POLL_S <= DURATION_S; k++) {
    const serverNow = T0 + k * POLL_S + LATENCY_S;
    for (let i = 0; i < 24; i++) {
      const at = fleet.reportTime(i, k, POLL_S);
      const id = fleet.id(i);
      if (last.get(id) === at) continue;
      last.set(id, at);
      const r = fleet.report(i, at);
      out.push([
        serverNow,
        id,
        T0 + at,
        r.lat,
        r.lon,
        r.alt,
        r.gs,
        r.trk,
        r.vr,
      ]);
    }
    const t = T0 + k * POLL_S - 2;
    // Stops reporting after 90 s: predicted, then stale, then removed.
    if (k <= 3)
      out.push([
        serverNow,
        "e00001",
        t,
        40,
        -30 + k * 0.08,
        11_000,
        240,
        90,
        0,
      ]);
    // Silent from 90 s to 150 s, then reports 30 km north of its course:
    // the drawn segment changes by more than crossfadeKm, a cross-fade.
    if (k <= 2 || k >= 5)
      out.push([
        serverNow,
        "e00002",
        t,
        10 + k * 0.05 + (k >= 5 ? 0.27 : 0),
        100,
        9_000,
        200,
        0,
        0,
      ]);
    // Crosses the antimeridian eastbound.
    out.push([
      serverNow,
      "e00003",
      t,
      -15,
      179.5 + k * 0.07,
      10_000,
      250,
      90,
      0,
    ]);
    // Missing altitude, speed and track; climbing.
    out.push([
      serverNow,
      "e00004",
      t,
      52 + k * 0.01,
      13,
      k % 2 ? null : 500 + k * 150,
      k % 3 ? null : 150,
      k % 3 ? null : 0,
      5,
    ]);
  }
  return out;
}

const round = (x: number, digits: number) =>
  Math.round(x * 10 ** digits) / 10 ** digits;

/** The part of MotionModel and WasmMotionModel that the test drives. */
type Model = Pick<MotionModel, "ingest" | "frame">;

/** Replays the ingests and draws a frame every FRAME_S seconds. */
function run(
  ingests: Ingest[],
  model: Model = new MotionModel({ nextPollS: POLL_S }),
): Golden["frames"] {
  const frames: Golden["frames"] = [];
  let next = 0;
  for (let n = 0; n * FRAME_S <= DURATION_S + 60; n++) {
    const serverNow = T0 + n * FRAME_S;
    const before = next;
    while (next < ingests.length && ingests[next][0] <= serverNow) {
      const [now, id, t, lat, lon, alt, gs, trk, vr] = ingests[next++];
      const sample: MotionSample = { t, lat, lon, alt, gs, trk, vr };
      model.ingest(id, sample, now);
    }
    const states = model.frame(serverNow);
    if (n % RECORD && next === before) continue;
    frames.push({
      serverNow,
      states: states.map((s) => [
        s.id,
        round(s.lat, 7),
        round(s.lon, 7),
        round(s.alt, 2),
        round(s.heading, 3),
        round(s.speed, 3),
        round(s.vr, 3),
        round(s.opacity, 4),
        s.phase,
        s.ghost ? round(s.ghost.opacity, 4) : null,
      ]),
    });
  }
  return frames;
}

/** Metres between two points on the sphere the model uses. */
function metres(lat1: number, lon1: number, lat2: number, lon2: number) {
  const r = Math.PI / 180;
  const a =
    Math.sin(((lat2 - lat1) * r) / 2) ** 2 +
    Math.cos(lat1 * r) *
      Math.cos(lat2 * r) *
      Math.sin(((lon2 - lon1) * r) / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(a)));
}

const angle = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);

if (process.env.UPDATE_GOLDEN) {
  test("regenerates the golden motion fixture", () => {
    const ingests = scenario();
    const golden: Golden = {
      note: "Generated by tests/motion-golden.test.ts with UPDATE_GOLDEN=1. Do not edit.",
      nextPollS: POLL_S,
      ingests,
      frames: run(ingests),
    };
    writeFileSync(FIXTURE, JSON.stringify(golden) + "\n");
  });
} else {
  const golden = JSON.parse(readFileSync(FIXTURE, "utf8")) as Golden;

  test("motion matches the golden fixture within 1 m", () => {
    expectGolden(golden, new MotionModel({ nextPollS: golden.nextPollS }));
  });

  test("the WebAssembly kernel matches the same fixture", async () => {
    const kernel = await instantiateKernel(readFileSync(KERNEL));
    expectGolden(
      golden,
      new WasmMotionModel(kernel, { nextPollS: golden.nextPollS }),
    );
  });
}

function expectGolden(golden: Golden, model: Model): void {
  const frames = run(golden.ingests, model);
  expect(frames.length).toBe(golden.frames.length);
  let compared = 0;
  golden.frames.forEach((want, f) => {
    const got = frames[f];
    const at = `at ${want.serverNow - T0} s`;
    expect(
      got.states.map((s) => s[0]),
      at,
    ).toEqual(want.states.map((s) => s[0]));
    want.states.forEach((w, i) => {
      const g = got.states[i];
      const what = `${w[0]} ${at}`;
      expect(metres(w[1], w[2], g[1], g[2]), `${what}: position`).toBeLessThan(
        1,
      );
      expect(Math.abs(w[3] - g[3]), `${what}: altitude`).toBeLessThan(1);
      expect(angle(w[4], g[4]), `${what}: heading`).toBeLessThan(0.05);
      expect(Math.abs(w[5] - g[5]), `${what}: speed`).toBeLessThan(0.05);
      expect(Math.abs(w[6] - g[6]), `${what}: vertical rate`).toBeLessThan(
        0.01,
      );
      expect(Math.abs(w[7] - g[7]), `${what}: opacity`).toBeLessThan(0.002);
      expect(g[8], `${what}: phase`).toBe(w[8]);
      expect(g[9] === null, `${what}: ghost`).toBe(w[9] === null);
      if (w[9] !== null && g[9] !== null)
        expect(Math.abs(w[9] - g[9]), `${what}: ghost opacity`).toBeLessThan(
          0.002,
        );
      compared++;
    });
  });
  // The scenario covers every phase and a cross-fade.
  const all = golden.frames.flatMap((f) => f.states);
  for (const phase of ["interpolated", "predicted", "stale"])
    expect(
      all.some((s) => s[8] === phase),
      phase,
    ).toBe(true);
  expect(
    all.some((s) => s[9] !== null),
    "a cross-fade",
  ).toBe(true);
  expect(compared).toBeGreaterThan(1000);
}
