// The WebAssembly motion kernel (`?motion=wasm`, server/motion-kernel):
// it draws what MotionModel draws, frame by frame, and the motion worker
// loads it before it handles any other message. `npm test` builds the
// module first (`pretest`). The golden motion test holds both models to the
// same fixture; this file compares them with each other.
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { EARTH_RADIUS_M } from "../src/domain/earth.ts";
import { SyntheticFleet } from "../src/bench/fleet.ts";
import { MotionFrame, MotionModel } from "../src/motion/model.ts";
import {
  instantiateKernel,
  WasmMotionModel,
  type MotionKernel,
} from "../src/motion/wasm/kernel.ts";
import { MotionWorkerHost } from "../src/motion/worker/host.ts";
import {
  BatchBuilder,
  PROTOCOL,
  type FrameMessage,
  type FromWorker,
} from "../src/motion/worker/protocol.ts";

const BYTES = readFileSync(
  new URL("../src/motion/wasm/motion_kernel.wasm", import.meta.url),
);
const kernel = () => instantiateKernel(BYTES);

test("the kernel's Earth radius is the client's", async () => {
  expect((await kernel()).earth_radius_m()).toBe(EARTH_RADIUS_M);
});

describe("WasmMotionModel", () => {
  /** Largest difference of each field, over every aircraft both drew. */
  function compare(js: MotionFrame, wasm: MotionFrame, worst: Worst): void {
    for (let i = 0; i < js.count; i++) {
      const id = js.ids[i];
      if (id === null || !js.drawn[i]) continue;
      const k = wasm.indexOf(id);
      if (k < 0) {
        worst.mismatches.push(`${id}: not drawn by the kernel`);
        continue;
      }
      const d = (a: number, b: number) =>
        Number.isNaN(a) && Number.isNaN(b) ? 0 : Math.abs(a - b);
      for (let c = 0; c < 3; c++) {
        worst.pos = Math.max(
          worst.pos,
          d(js.pos[i * 3 + c], wasm.pos[k * 3 + c]),
        );
        worst.vel = Math.max(
          worst.vel,
          d(js.vel[i * 3 + c], wasm.vel[k * 3 + c]),
        );
      }
      worst.alt = Math.max(worst.alt, d(js.alt[i], wasm.alt[k]));
      const h = Math.abs(((js.heading[i] - wasm.heading[k] + 540) % 360) - 180);
      worst.heading = Math.max(worst.heading, h);
      worst.opacity = Math.max(
        worst.opacity,
        d(js.opacity[i], wasm.opacity[k]),
      );
      worst.ghost = Math.max(
        worst.ghost,
        d(js.ghostOpacity[i], wasm.ghostOpacity[k]),
      );
      if (wasm.phase[k] !== js.phase[i]) worst.mismatches.push(`${id}: phase`);
      worst.compared++;
    }
    for (let k = 0; k < wasm.count; k++) {
      const id = wasm.ids[k];
      if (id !== null && wasm.drawn[k] && js.indexOf(id) < 0)
        worst.mismatches.push(`${id}: drawn only by the kernel`);
    }
  }
  interface Worst {
    pos: number;
    vel: number;
    alt: number;
    heading: number;
    opacity: number;
    ghost: number;
    compared: number;
    mismatches: string[];
  }

  test("draws the same frames as MotionModel for 300 benchmark aircraft", async () => {
    const POLL_S = 10;
    const T0 = 1_800_000_000;
    const N = 300;
    const fleet = new SyntheticFleet(3);
    const js = new MotionModel({ nextPollS: POLL_S });
    const wasm = new WasmMotionModel(await kernel(), { nextPollS: POLL_S });
    const worst: Worst = {
      pos: 0,
      vel: 0,
      alt: 0,
      heading: 0,
      opacity: 0,
      ghost: 0,
      compared: 0,
      mismatches: [],
    };
    let poll = 0;
    // 10 frames a second for 150 s: past the draw delay, through 15 polls.
    for (let n = 0; n <= 10 * 150; n++) {
      const serverNow = T0 + n / 10;
      if (serverNow >= T0 + poll * POLL_S + 0.4) {
        for (let i = 0; i < N; i++) {
          const id = fleet.id(i);
          // Every 7th aircraft leaves for two polls, then comes back:
          // removed slots are reused by others and by itself.
          if (i % 7 === poll % 7 && poll % 3 !== 2) {
            js.remove(id);
            wasm.remove(id);
            continue;
          }
          const r = fleet.report(i, fleet.reportTime(i, poll, POLL_S));
          const s = { ...r, t: T0 + r.t };
          js.ingest(id, s, serverNow);
          wasm.ingest(id, s, serverNow);
        }
        poll++;
      }
      compare(js.draw(serverNow), wasm.draw(serverNow), worst);
    }
    expect(worst.mismatches.slice(0, 5)).toEqual([]);
    expect(worst.compared).toBeGreaterThan(100_000);
    // Unit vectors: 1e-12 is 6 µm on the Earth.
    expect(worst.pos).toBeLessThan(1e-12);
    expect(worst.vel).toBeLessThan(1e-6);
    expect(worst.alt).toBeLessThan(1e-6);
    expect(worst.heading).toBeLessThan(1e-6);
    expect(worst.opacity).toBeLessThan(1e-9);
    expect(worst.ghost).toBeLessThan(1e-9);
  });

  test("an aircraft that goes stale is dropped, and its slot reused", async () => {
    const m = new WasmMotionModel(await kernel());
    const s = (t: number) => ({
      t,
      lat: 50,
      lon: 8,
      alt: 10_000,
      gs: 230,
      trk: 90,
      vr: 0,
    });
    m.ingest("a", s(1000), 1000);
    expect(m.draw(1040).indexOf("a")).toBe(0);
    m.draw(1000 + m.delayS + 200);
    expect(m.has("a")).toBe(false);
    m.ingest("b", s(2000), 2000);
    expect(m.draw(2040).indexOf("b")).toBe(0);
  });
});

describe("motion worker host with the WebAssembly kernel", () => {
  const sample = {
    t: 100,
    lat: 50,
    lon: 8,
    alt: 10_000,
    gs: 230,
    trk: 90,
    vr: 0,
  };
  function poll() {
    const b = new BatchBuilder();
    b.ingest("a", sample, 110);
    return b.take(1)!;
  }
  function host(load: () => Promise<MotionKernel>) {
    const out: FromWorker[] = [];
    const h = new MotionWorkerHost(
      (m) => out.push(m),
      () => 0,
      load,
    );
    return { h, out };
  }
  const init = {
    type: "init",
    protocol: PROTOCOL,
    config: {},
    kernel: "wasm",
  } as const;

  test("queues messages while the kernel loads, then draws with it", async () => {
    let resolve!: (k: MotionKernel) => void;
    const loading = new Promise<MotionKernel>((r) => (resolve = r));
    const { h, out } = host(() => loading);
    h.handle(init);
    h.handle(poll());
    h.handle({ type: "draw", serverNow: 140 });
    expect(out).toEqual([]);

    const k = await kernel();
    let draws = 0;
    const counted = {
      ...k,
      draw: (now: number, n: number) => (draws++, k.draw(now, n)),
    };
    resolve(counted);
    await loading;
    await Promise.resolve();
    expect(draws).toBe(1);
    expect(out).toHaveLength(1);
    const f = out[0] as FrameMessage;
    expect(f).toMatchObject({ type: "frame", ack: 1, count: 1 });
    expect(f.changes).toEqual([[0, "a"]]);

    // The same frame as the TypeScript model draws.
    const js = new MotionModel();
    js.ingest("a", sample, 110);
    const want = js.draw(140);
    expect(new Float64Array(f.buffer, 0, 3)).toEqual(want.pos.subarray(0, 3));
  });

  test("a kernel that fails to load is reported, and the queue still runs", async () => {
    const { h, out } = host(() => Promise.reject(new Error("HTTP 404")));
    h.handle(init);
    h.handle(poll());
    h.handle({ type: "draw", serverNow: 140 });
    await new Promise((r) => setTimeout(r, 0));
    expect(out[0]).toEqual({
      type: "error",
      message: "motion kernel: Error: HTTP 404",
    });
    // The main thread falls back on the error; the worker keeps answering.
    expect(out[1]).toMatchObject({ type: "frame", ack: 1 });
  });

  test("a worker without a kernel loader reports an error", () => {
    const out: FromWorker[] = [];
    new MotionWorkerHost((m) => out.push(m)).handle(init);
    expect(out).toEqual([
      {
        type: "error",
        message: "this motion worker has no WebAssembly kernel",
      },
    ]);
  });
});
