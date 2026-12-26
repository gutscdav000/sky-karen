// The motion worker's protocol, run in Node without a real Worker: the main
// side (WorkerMotion) talks to the worker side (MotionWorkerHost) through a
// fake port that clones each message with structuredClone, transferring its
// buffers as postMessage does.
import { describe, expect, test, vi } from "vitest";
import {
  MotionFrame,
  MotionModel,
  type MotionSample,
} from "../src/motion/model.ts";
import { MotionWorkerHost } from "../src/motion/worker/host.ts";
import { WorkerMotion, type WorkerLike } from "../src/motion/worker/client.ts";
import {
  BatchBuilder,
  Membership,
  PROTOCOL,
  SentIds,
  SlotTable,
  applyBatch,
  type FromWorker,
  type ToWorker,
} from "../src/motion/worker/protocol.ts";
import { ApiClient } from "../src/api/client.ts";
import type { LiveResponse } from "../src/api/types.ts";
import { LiveSource } from "../src/data/live/source.ts";
import { motionMode } from "../src/data/select.ts";
import fullJson from "../../contracts/fixtures/v1/live-full.json";

const sample = (t: number, lon: number, extra: Partial<MotionSample> = {}) => ({
  t,
  lat: 50,
  lon,
  alt: 10_000,
  gs: 230,
  trk: 90,
  vr: 0,
  ...extra,
});

/** A worker in this thread: messages wait in queues until `pump`. */
function fakeWorker(now = () => 0) {
  const toWorker: ToWorker[] = [];
  const toMain: FromWorker[] = [];
  const sent: ToWorker[] = [];
  let onMessage: (m: FromWorker) => void = () => {};
  let onError: (r: string) => void = () => {};
  let terminated = false;
  const host = new MotionWorkerHost(
    (msg, transfer) => toMain.push(structuredClone(msg, { transfer })),
    now,
  );
  const worker: WorkerLike = {
    post(msg, transfer) {
      sent.push(msg);
      toWorker.push(structuredClone(msg, { transfer }));
    },
    listen(m, e) {
      onMessage = m;
      onError = e;
    },
    terminate() {
      terminated = true;
    },
  };
  return {
    worker,
    host,
    sent,
    get terminated() {
      return terminated;
    },
    error: (reason: string) => onError(reason),
    /** Delivers every queued message, both ways. */
    pump() {
      while (toWorker.length) host.handle(toWorker.shift()!);
      while (toMain.length) onMessage(toMain.shift()!);
    },
  };
}

function engine(
  options: Partial<ConstructorParameters<typeof WorkerMotion>[1]> = {},
) {
  const w = fakeWorker();
  const failures: string[] = [];
  const draws: number[] = [];
  const e = new WorkerMotion(w.worker, {
    onFailure: (r) => failures.push(r),
    onFrame: (ms) => draws.push(ms),
    ...options,
  });
  return { w, e, failures, draws };
}

describe("poll batches", () => {
  test("replay ingests and removals in call order, nulls kept", () => {
    const b = new BatchBuilder();
    b.setNextPollS(5);
    b.ingest("a", sample(100, 1, { alt: null, gs: null }), 110);
    b.remove("b");
    b.ingest("b", sample(101, 2, { trk: null, vr: null }), 111);
    const msg = b.take(1)!;
    expect(b.empty).toBe(true);
    const calls: unknown[] = [];
    applyBatch(
      {
        setNextPollS: (s) => calls.push(["poll", s]),
        ingest: (id, s, now) => calls.push(["ingest", id, s, now]),
        remove: (id) => calls.push(["remove", id]),
      },
      structuredClone(msg, { transfer: [msg.data.buffer] }),
    );
    expect(calls).toEqual([
      ["poll", 5],
      ["ingest", "a", sample(100, 1, { alt: null, gs: null }), 110],
      ["remove", "b"],
      ["ingest", "b", sample(101, 2, { trk: null, vr: null }), 111],
    ]);
  });

  test("an empty batch sends nothing; the poll interval goes before the ops", () => {
    const b = new BatchBuilder();
    expect(b.take(1)).toBeUndefined();
    b.ingest("a", sample(1, 0), 2);
    expect(() => b.setNextPollS(5)).toThrow();
  });
});

describe("slot table", () => {
  test("the worker sends only changed slots; the main thread follows", () => {
    const sent = new SentIds();
    const table = new SlotTable();
    let d = sent.diff(["a", "b"], 2);
    expect(d).toEqual({
      from: 0,
      to: 1,
      changes: [
        [0, "a"],
        [1, "b"],
      ],
    });
    table.apply(d);
    expect(sent.diff(["a", "b"], 2).changes).toEqual([]);
    // a leaves and c takes its slot.
    d = sent.diff(["c", "b"], 2);
    table.apply(d);
    expect(table.slots.get("c")).toEqual({ slot: 0 });
    expect(table.slots.has("a")).toBe(false);
    expect(table.ids).toEqual(["c", "b"]);
    d = sent.diff([null, "b"], 2);
    table.apply(d);
    expect(table.slots.has("c")).toBe(false);
    expect(table.version).toBe(3);
  });

  test("a frame that skips a version throws", () => {
    const table = new SlotTable();
    expect(() => table.apply({ from: 1, to: 2, changes: [] })).toThrow(
      /out of step/,
    );
  });

  test("membership counts ingests and removals the worker has not acknowledged", () => {
    const table = new SlotTable();
    const m = new Membership();
    m.add("a", 1);
    expect(m.has("a", table)).toBe(true);
    table.apply({ from: 0, to: 1, changes: [[0, "a"]] });
    m.acknowledge(1);
    m.remove("a", 2);
    expect(m.has("a", table)).toBe(false);
    m.add("a", 3);
    expect(m.has("a", table)).toBe(true);
    // A frame drawn before batch 3 dropped a; batch 3 brings it back.
    table.apply({ from: 1, to: 2, changes: [[0, null]] });
    m.acknowledge(2);
    expect(m.has("a", table)).toBe(true);
    m.acknowledge(3);
    expect(m.has("a", table)).toBe(false);
  });
});

describe("WorkerMotion", () => {
  test("draws what the model draws, at the predicted time", () => {
    const { w, e, draws } = engine();
    const ref = new MotionModel();
    for (const m of [e, ref]) {
      m.ingest("a", sample(100, 0), 100);
      m.ingest("b", sample(100, 1), 100);
      m.ingest("a", sample(110, 0.1), 110);
      m.ingest("b", sample(110, 1.1), 110);
    }
    expect(e.has("a")).toBe(true);
    expect(e.draw(112).count).toBe(0); // Nothing delivered yet.
    let t = 112;
    for (let i = 0; i < 20; i++) {
      w.pump();
      t += 1 / 30;
      const f = e.draw(t);
      const g = ref.draw(f.serverNow);
      // The worker drew for one frame interval past the previous call.
      expect(t - f.serverNow).toBeLessThan(1 / 30);
      for (const id of ["a", "b"]) {
        const i = f.indexOf(id);
        expect(i).toBeGreaterThanOrEqual(0);
        const j = g.indexOf(id);
        expect([...f.pos.subarray(i * 3, i * 3 + 3)]).toEqual([
          ...g.pos.subarray(j * 3, j * 3 + 3),
        ]);
        expect(f.alt[i]).toBe(g.alt[j]);
        expect(f.heading[i]).toBe(g.heading[j]);
        expect(f.opacity[i]).toBe(g.opacity[j]);
      }
    }
    expect(draws.length).toBe(20);
    expect(w.sent[0]).toMatchObject({ type: "init", protocol: PROTOCOL });
  });

  test("a frame says which time its aircraft are drawn at, as the model's does", () => {
    const { w, e } = engine({ config: { nextPollS: 60, marginS: 5 } });
    const direct = new MotionModel({ nextPollS: 60, marginS: 5 });
    for (const m of [e, direct]) m.ingest("a", sample(100, 8), 105);
    expect(e.draw(170).time).toBeNaN(); // no frame yet
    expect(direct.draw(170).time).toBe(105);
    w.pump();
    const drawnFor = () =>
      w.sent.filter((m) => m.type === "draw").at(-1)!.serverNow;
    expect(e.draw(170.1).time).toBeCloseTo(170 + 1 / 60 - 65, 6);
    // A longer poll interval: the delay in use moves gradually, not at once.
    for (const m of [e, direct]) m.setNextPollS(120);
    w.pump();
    e.draw(170.2);
    const asked = drawnFor();
    w.pump();
    const f = e.draw(170.3);
    expect(f.time).toBeGreaterThan(asked - 67);
    expect(f.time).toBeLessThan(asked - 64.9);
  });

  test("two buffers go back and forth, transferred, never copied", () => {
    const { w, e } = engine();
    e.ingest("a", sample(100, 0), 110);
    const seen: Float64Array[] = [];
    for (let i = 0; i < 6; i++) {
      w.pump();
      const f = e.draw(110 + i / 60);
      seen.push(f.pos);
    }
    const draws = w.sent.filter((m) => m.type === "draw");
    // The first request has no buffer to hand back; then each hands back
    // the one the main thread used before, so two buffers go round.
    expect(draws.map((m) => m.buffer !== undefined)).toEqual([
      false,
      true,
      true,
      true,
      true,
      true,
    ]);
    // A buffer handed back is detached here: the main thread cannot read it.
    for (const m of draws.slice(1)) expect(m.buffer!.byteLength).toBe(0);
    // The frame in use stays readable until the next draw.
    expect(seen.at(-1)!.length).toBeGreaterThan(0);
    // Each older one went back to the worker.
    expect(seen.slice(1, -1).every((p) => p.length === 0)).toBe(true);
  });

  test("a removed aircraft's slot goes to the next one, in step on both sides", () => {
    const { w, e } = engine();
    e.ingest("a", sample(100, 0), 110);
    e.ingest("b", sample(100, 1), 110);
    w.pump();
    e.draw(110);
    w.pump();
    const f = e.draw(110.02);
    const slotA = f.indexOf("a");
    e.remove("a");
    expect(e.has("a")).toBe(false);
    e.ingest("c", sample(101, 2), 111);
    expect(e.has("c")).toBe(true);
    w.pump();
    e.draw(110.04);
    w.pump();
    const g = e.draw(110.06);
    expect(g.indexOf("a")).toBe(-1);
    expect(g.indexOf("c")).toBe(slotA);
    expect(g.ids[slotA]).toBe("c");
    expect(g.indexOf("b")).toBe(f.indexOf("b"));
  });

  test("an aircraft the worker drops as stale leaves the main thread's table", () => {
    const { w, e } = engine();
    e.ingest("a", sample(100, 0), 110);
    w.pump();
    e.draw(110);
    w.pump();
    e.draw(110.02);
    expect(e.has("a")).toBe(true);
    const late = 100 + e.delayS + e.config.staleRemoveS + 1;
    w.pump();
    e.draw(late);
    w.pump();
    e.draw(late + 0.02);
    expect(e.has("a")).toBe(false);
  });

  test("an error from the worker, or no frame in time, fails it once", () => {
    const a = engine();
    a.w.error("boom");
    a.w.error("again");
    expect(a.failures).toEqual(["boom"]);
    expect(a.w.terminated).toBe(true);
    expect(a.e.dead).toBe(true);

    let ms = 0;
    const b = engine({ now: () => ms, timeoutMs: 100 });
    b.e.draw(1);
    ms = 50;
    for (let i = 1; i <= 5; i++) b.e.draw(1 + i / 100);
    expect(b.failures).toEqual([]);
    // A page that was frozen: long ago, but few frames since.
    ms = 10_000;
    for (let i = 1; i <= 3; i++) b.e.draw(2 + i / 100);
    expect(b.failures).toEqual([]);
    const c = engine({ now: () => ms, timeoutMs: 100 });
    ms = 0;
    c.e.draw(1);
    ms = 150;
    for (let i = 1; i <= 10; i++) c.e.draw(1 + i / 100);
    expect(c.failures).toEqual(["no frame from the motion worker in 100 ms"]);
  });

  test("the host reports a protocol mismatch as an error", () => {
    const out: FromWorker[] = [];
    const host = new MotionWorkerHost((m) => out.push(m));
    host.handle({ type: "init", protocol: PROTOCOL + 1, config: {} });
    expect(out[0]).toMatchObject({ type: "error" });
  });

  test("a read at an earlier time asks for no frame and keeps the cadence", () => {
    const { w, e } = engine();
    e.ingest("a", sample(100, 0), 110);
    let t = 110;
    for (let i = 0; i < 10; i++) {
      w.pump();
      e.draw((t += 1 / 30));
    }
    w.pump();
    const before = w.sent.filter((m) => m.type === "draw").length;
    e.draw(110); // The card, at a whole second.
    expect(w.sent.filter((m) => m.type === "draw").length).toBe(before);
    e.draw((t += 1 / 30));
    const last = w.sent.filter((m) => m.type === "draw").at(-1)!;
    expect(last.type === "draw" && last.serverNow - t).toBeCloseTo(1 / 30, 2);
  });

  test("adopt keeps a buffer only if every slot fits", () => {
    const m = new MotionModel();
    for (let i = 0; i < 3; i++) m.ingest(`a${i}`, sample(100, i), 110);
    const small = new ArrayBuffer(MotionFrame.bytes(2));
    m.adopt(small);
    expect(m.draw(110).buffer).not.toBe(small);
    const big = new ArrayBuffer(MotionFrame.bytes(8));
    m.adopt(big);
    expect(m.draw(110).buffer).toBe(big);
  });
});

describe("LiveSource with the motion worker", () => {
  const full = fullJson as LiveResponse;
  const never = new ApiClient("/api/v1", () =>
    Promise.reject(new Error("unused")),
  );
  const poll = (s: LiveSource) =>
    s.onPoll({
      kind: "data",
      body: full,
      sentS: full.server_time,
      receivedS: full.server_time,
    });

  test("shows the same aircraft as the main thread, and falls back on failure", async () => {
    const w = fakeWorker();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const worker = new LiveSource({
      label: "w",
      client: never,
      motionWorker: () => w.worker,
      now: () => full.server_time,
    });
    const main = new LiveSource({
      label: "m",
      client: never,
      now: () => full.server_time,
    });
    expect(worker.motionMode()).toBe("worker");
    expect(main.motionMode()).toBe("main");
    poll(worker);
    poll(main);
    expect(worker.flights().map((f) => f.icao24)).toEqual(
      main.flights().map((f) => f.icao24),
    );
    const t = full.server_time - main.renderDelayS() + 1;
    for (let i = 0; i < 3; i++) {
      await Promise.resolve(); // The batch goes out in a microtask.
      w.pump();
      worker.fleetFrame(t + i / 60);
    }
    const id = main.flights()[0].icao24;
    const at = t + 3 / 60;
    w.pump();
    const p = worker.flights()[0].position(at);
    expect(worker.flights()[0].icao24).toBe(id);
    expect(p.opacity).toBeGreaterThan(0);

    w.error("boom");
    expect(worker.motionMode()).toBe("main");
    expect(warn).toHaveBeenCalled();
    expect(worker.flights().length).toBe(main.flights().length);
    expect(worker.flights()[0].position(at + 1).opacity).toBeGreaterThanOrEqual(
      0,
    );
    warn.mockRestore();
  });

  test("a worker that cannot start leaves the model on the main thread", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const s = new LiveSource({
      label: "x",
      client: never,
      motionWorker: () => {
        throw new Error("no workers here");
      },
    });
    expect(s.motionMode()).toBe("main");
    warn.mockRestore();
  });

  test("?motion= picks the mode; without Worker it is the main thread", () => {
    const q = (s: string) => new URLSearchParams(s);
    expect(motionMode(q("?motion=main"), true)).toBe("main");
    expect(motionMode(q("?motion=worker"), true)).toBe("worker");
    expect(motionMode(q("?motion=worker"), false)).toBe("main");
  });
});
