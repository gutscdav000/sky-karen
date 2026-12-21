import { afterEach, test } from "vitest";
import { MotionModel } from "../src/motion/index.ts";
import assert from "node:assert/strict";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import {
  bucketOf,
  bucketRange,
  Histogram,
} from "../src/telemetry/histogram.ts";
import {
  DROPPED_MS,
  FrameRecorder,
  frameWindows,
  measuredDrawStates,
  measuredSceneSteps,
  measuredWorkerDraw,
  PHASES,
} from "../src/telemetry/frames.ts";
import { clientResource } from "../src/telemetry/otel.ts";
import type { SceneSteps } from "../src/rendering/scene.ts";
import type { FrameSegment } from "../src/telemetry/index.ts";

const exporter = new InMemorySpanExporter();
const tracer = new TracerProvider({
  spanProcessors: [new SimpleSpanProcessor({ exporter })],
}).getTracer("test");
afterEach(() => exporter.reset());

/** A clock the test moves by hand, in ms. */
function manualClock() {
  let now = 0;
  return { now: () => now, advance: (ms: number) => void (now += ms) };
}

test("every value falls in a bucket that contains it", () => {
  for (const us of [0, 1, 15, 16, 17, 31, 32, 1000, 33_333, 2 ** 24 - 1]) {
    const { low, width } = bucketRange(bucketOf(us));
    assert.ok(low <= us && us < low + width, `${us} in [${low}, +${width})`);
    assert.ok(width === 1 || width / low <= 1 / 16, `bucket too wide at ${us}`);
  }
});

test("percentiles are within the bucket error", () => {
  const h = new Histogram();
  for (let i = 1; i <= 1000; i++) h.add(i / 10); // 0.1 … 100 ms
  for (const [q, exact] of [
    [0.5, 50],
    [0.95, 95],
    [0.99, 99],
  ]) {
    const got = h.quantile(q);
    assert.ok(Math.abs(got - exact) / exact <= 0.0625, `p${q * 100}: ${got}`);
  }
  assert.equal(h.max, 100);
  assert.equal(h.count, 1000);
  h.reset();
  assert.equal(h.quantile(0.5), 0);
});

test("a stage records its own time, without the stages inside it", () => {
  const clock = manualClock();
  const rec = new FrameRecorder(clock.now);
  const steps = measuredSceneSteps(rec, {
    convert: () => {
      clock.advance(2);
      // The first position call runs the motion model: 3 ms of it.
      measuredDrawStates(
        rec,
        () => (clock.advance(3), new MotionModel().draw(0)),
      )(0);
      clock.advance(1);
    },
    instances: () => clock.advance(4),
    overlay: () => clock.advance(0.5),
    map: () => clock.advance(7),
    render: () => clock.advance(6),
  } as unknown as SceneSteps);
  const loop = frameWindows(tracer, rec, {
    view: () => "globe",
    aircraft: () => 9,
  });
  loop.frame(100, () => {
    clock.advance(1); // outside every stage: "other"
    steps.convert([], undefined, 0);
    steps.instances(0);
    steps.render();
  });
  const [frame, model, convert, instances, , , render, other] = rec.phases;
  assert.equal(frame.max, 17);
  assert.equal(model.max, 3);
  assert.equal(convert.max, 3);
  assert.equal(instances.max, 4);
  assert.equal(render.max, 6);
  assert.equal(other.max, 1);
});

test("measured adapters forward arguments and results unchanged", () => {
  const rec = new FrameRecorder();
  const calls: unknown[][] = [];
  const inner = {
    convert: (...a: unknown[]) => void calls.push(["convert", ...a]),
    instances: (...a: unknown[]) => void calls.push(["instances", ...a]),
    overlay: (...a: unknown[]) => (calls.push(["overlay", ...a]), undefined),
    map: (...a: unknown[]) => (calls.push(["map", ...a]), "drawn"),
    render: () => void calls.push(["render"]),
  } as unknown as SceneSteps;
  const steps = measuredSceneSteps(rec, inner);
  const list = [] as never[];
  steps.convert(list, undefined, 5);
  steps.instances(3);
  const local = {} as never;
  assert.equal(
    (steps.map as (...a: unknown[]) => unknown)(local, "ctx", 7),
    "drawn",
  );
  steps.render();
  assert.deepEqual(calls, [
    ["convert", list, undefined, 5],
    ["instances", 3],
    ["map", local, "ctx", 7],
    ["render"],
  ]);
  const states = new Map([["a", {}]]);
  assert.equal(measuredDrawStates(rec, () => states as never)(1), states);
});

test("the worker's draw time and the frame's age are their own series, outside frame", () => {
  const clock = manualClock();
  const rec = new FrameRecorder(clock.now);
  const forwarded: number[] = [];
  measuredWorkerDraw(rec, (ms) => void forwarded.push(ms))(2.5);
  assert.deepEqual(forwarded, [2.5]);
  const frame = { serverNow: 99.99 };
  const draw = measuredDrawStates(rec, () => frame as never);
  rec.begin(PHASES.indexOf("frame"));
  assert.equal(draw(100), frame);
  clock.advance(4);
  rec.end();
  const at = (name: string) => rec.phases[PHASES.indexOf(name as never)];
  assert.equal(at("model.worker").max, 2.5);
  assert.ok(Math.abs(at("model.age").max - 10) < 1e-6, "10 ms old");
  assert.equal(at("frame").max, 4);
  assert.equal(at("other").max, 4, "the worker time is not nested in frame");

  const loop = frameWindows(tracer, rec, {
    view: () => "globe",
    aircraft: () => 1,
    motion: () => "worker",
  });
  loop.frame(0, () => {});
  loop.stop();
  const span = exporter.getFinishedSpans()[0];
  assert.equal(span.attributes["motion.mode"], "worker");
});

test("a window becomes one frame.window span, ended early by a view change", () => {
  const clock = manualClock();
  const rec = new FrameRecorder(clock.now);
  let view = "globe";
  const rate = { mode: "auto", capped: false };
  const loop = frameWindows(
    tracer,
    rec,
    { view: () => view, aircraft: () => 120, rate: () => rate },
    10_000,
  );
  const draw = (ms: number) => () => clock.advance(ms);
  clock.advance(1000);
  loop.frame(1000, draw(5));
  loop.frame(1033, draw(5));
  loop.frame(1033 + DROPPED_MS + 10, draw(20)); // a late frame
  view = "map";
  rate.capped = true;
  loop.frame(1200, draw(8)); // ends the globe window
  assert.equal(exporter.getFinishedSpans().length, 1);
  const globe = exporter.getFinishedSpans()[0];
  assert.equal(globe.name, "frame.window");
  assert.equal(globe.parentSpanContext, undefined);
  assert.equal(globe.attributes.view, "globe");
  assert.equal(globe.attributes.frames, 3);
  assert.equal(globe.attributes["frames.dropped"], 1);
  assert.equal(globe.attributes.aircraft, 120);
  assert.equal(globe.attributes["frame.rate.mode"], "auto");
  assert.equal(globe.attributes["frames.capped"], 0);
  assert.equal(globe.attributes["frame.max_ms"], 20);
  assert.equal(globe.attributes["frame.interval.count"], 2);
  assert.equal(
    globe.attributes["render.count"],
    undefined,
    "no render stage ran",
  );

  loop.frame(1200 + 10_000, draw(8)); // the map window is 10 s old
  const map = exporter.getFinishedSpans()[1];
  assert.equal(map.attributes.view, "map");
  assert.equal(map.attributes.frames, 1);
  assert.equal(map.attributes["frames.capped"], 1, "drawn while capped");
  loop.stop();
  assert.equal(exporter.getFinishedSpans().length, 3);
});

test("a benchmark segment is one bench.phase span, whatever its length and view", () => {
  const clock = manualClock();
  const rec = new FrameRecorder(clock.now);
  let view = "globe";
  const summaries: Record<string, unknown>[] = [];
  let segment: FrameSegment | undefined;
  const loop = frameWindows(
    tracer,
    rec,
    { view: () => view, aircraft: () => 5000, segment: () => segment },
    10_000,
  );
  const draw = (ms: number) => () => clock.advance(ms);
  loop.frame(0, draw(4)); // before the segment: an ordinary window
  segment = {
    attributes: { "bench.fleet": 5000, "bench.phase": "region" },
    done: (s) => summaries.push(s),
  };
  loop.frame(100, draw(6));
  view = "region"; // the camera arrives: same segment
  loop.frame(133, draw(6));
  loop.frame(15_000, draw(6)); // longer than a window: same segment
  assert.deepEqual(
    exporter.getFinishedSpans().map((s) => s.name),
    ["frame.window"],
  );
  segment = undefined;
  loop.frame(15_033, draw(4)); // ends the segment
  const spans = exporter.getFinishedSpans();
  assert.deepEqual(
    spans.map((s) => s.name),
    ["frame.window", "bench.phase"],
  );
  const phase = spans[1].attributes;
  assert.equal(phase["bench.phase"], "region");
  assert.equal(phase["bench.fleet"], 5000);
  assert.equal(phase.frames, 3);
  assert.equal(phase.view, "region");
  assert.equal(phase["frames.dropped"], 2); // 0 → 100 and 133 → 15000
  assert.deepEqual(summaries, [phase]);
  loop.stop();
});

test("the resource names the build, the label and the browser", () => {
  const r = clientResource("?trace=1&label=pixel-worker");
  assert.equal(r["service.name"], "sky-karen-client");
  assert.equal(r["service.version"], "dev");
  assert.equal(r["app.label"], "pixel-worker");
  assert.equal(clientResource("?trace=1")["app.label"], undefined);
});
