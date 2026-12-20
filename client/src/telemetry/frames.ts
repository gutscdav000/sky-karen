// Per-frame telemetry: how long each stage of a drawn frame takes, how often
// frames come late, and how long the main thread was blocked. A span per
// frame would be far too many, so each stage feeds a histogram and one
// `frame.window` span summarises every window:
//
//   frame.window   view, aircraft, frames, frames.dropped, viewport, …
//                  <phase>.p50_ms / .p95_ms / .p99_ms / .max_ms / .count
//                  frame.interval.*, blocking.*, heap.used_mb
//
// A window lasts WINDOW_MS, or ends early when the view changes (globe,
// region, map, chase) or the page is hidden, so it describes one view.
//
// The stages come from measured adapters of the ports the frame goes
// through, as with every span here: `LivePorts.drawStates` (the motion
// model) and the `SceneSteps` of `rendering/scene.ts`. A stage's time is its
// own: `convert` excludes the motion model run inside its first position
// call. `other` is the frame's time outside every stage.
import type { Attributes, Tracer } from "@opentelemetry/api";
import type { LivePorts } from "../data/live/source.ts";
import type { SceneSteps } from "../rendering/scene.ts";
import { Histogram } from "./histogram.ts";
import type { FrameContext, FrameTelemetry } from "./index.ts";

export const PHASES = [
  "frame",
  "model.frame",
  "convert",
  "instances",
  "overlay",
  "map",
  "render",
  "other",
] as const;
const [FRAME, MODEL, CONVERT, INSTANCES, OVERLAY, MAP, RENDER, OTHER] = [
  0, 1, 2, 3, 4, 5, 6, 7,
];

export const WINDOW_MS = 10_000;
/**
 * A drawn frame later than this after the previous one counts as dropped:
 * 1.5 times the 33 ms the frame loop aims for (it skips frames within 30 ms).
 */
export const DROPPED_MS = 50;
const MAX_DEPTH = 16;

/** Stage timings of the current window. Nested stages record their own time. */
export class FrameRecorder {
  readonly phases = PHASES.map(() => new Histogram());
  readonly interval = new Histogram();
  dropped = 0;
  private depth = 0;
  private readonly ids = new Int32Array(MAX_DEPTH);
  private readonly starts = new Float64Array(MAX_DEPTH);
  private readonly nested = new Float64Array(MAX_DEPTH);

  constructor(readonly now: () => number = () => performance.now()) {}

  begin(phase: number): void {
    const d = this.depth++;
    if (d >= MAX_DEPTH) return;
    this.ids[d] = phase;
    this.nested[d] = 0;
    this.starts[d] = this.now();
  }

  end(): void {
    const d = --this.depth;
    if (d >= MAX_DEPTH) return;
    const total = this.now() - this.starts[d];
    if (d > 0) this.nested[d - 1] += total;
    const phase = this.ids[d];
    if (phase === FRAME) {
      this.phases[FRAME].add(total);
      this.phases[OTHER].add(total - this.nested[d]);
    } else this.phases[phase].add(total - this.nested[d]);
  }

  reset(): void {
    for (const h of this.phases) h.reset();
    this.interval.reset();
    this.dropped = 0;
  }
}

/** `drawStates`, timed as `model.frame`. */
export function measuredDrawStates(
  rec: FrameRecorder,
  inner: LivePorts["drawStates"],
): LivePorts["drawStates"] {
  return (serverNow) => {
    rec.begin(MODEL);
    try {
      return inner(serverNow);
    } finally {
      rec.end();
    }
  };
}

/** `steps`, each timed as its stage. */
export function measuredSceneSteps(
  rec: FrameRecorder,
  steps: SceneSteps,
): SceneSteps {
  return {
    convert(list, f, t) {
      rec.begin(CONVERT);
      try {
        steps.convert(list, f, t);
      } finally {
        rec.end();
      }
    },
    instances(total) {
      rec.begin(INSTANCES);
      try {
        steps.instances(total);
      } finally {
        rec.end();
      }
    },
    overlay(...args) {
      rec.begin(OVERLAY);
      try {
        return steps.overlay(...args);
      } finally {
        rec.end();
      }
    },
    map(local, ...args) {
      rec.begin(MAP);
      try {
        return steps.map(local, ...args);
      } finally {
        rec.end();
      }
    },
    render() {
      rec.begin(RENDER);
      try {
        steps.render();
      } finally {
        rec.end();
      }
    },
  };
}

/** Main-thread blocking, from the browser's long-frame or long-task entries. */
interface Blocking {
  take(): Attributes;
  stop(): void;
}

function observeBlocking(): Blocking | undefined {
  const types =
    typeof PerformanceObserver === "undefined"
      ? []
      : (PerformanceObserver.supportedEntryTypes ?? []);
  // Long animation frames (Chromium) say how long input and rendering were
  // blocked; long tasks are the older, coarser signal.
  const type = types.includes("long-animation-frame")
    ? "long-animation-frame"
    : types.includes("longtask")
      ? "longtask"
      : undefined;
  if (!type) return undefined;
  let count = 0,
    blocking = 0,
    max = 0;
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      count++;
      blocking +=
        type === "longtask"
          ? Math.max(0, entry.duration - 50)
          : ((entry as PerformanceEntry & { blockingDuration?: number })
              .blockingDuration ?? 0);
      max = Math.max(max, entry.duration);
    }
  });
  observer.observe({ type, buffered: false });
  return {
    take() {
      const attributes = {
        "blocking.source": type,
        "blocking.count": count,
        "blocking.ms": round(blocking),
        "blocking.max_ms": round(max),
      };
      count = blocking = max = 0;
      return attributes;
    },
    stop: () => observer.disconnect(),
  };
}

/** What a window records about the screen and memory, where the browser says. */
function screenAttributes(): Attributes {
  const g = globalThis as {
    innerWidth?: number;
    innerHeight?: number;
    devicePixelRatio?: number;
    performance?: { memory?: { usedJSHeapSize: number } };
  };
  const out: Attributes = {};
  if (g.innerWidth !== undefined)
    out.viewport = `${g.innerWidth}x${g.innerHeight}`;
  if (g.devicePixelRatio !== undefined)
    out["device.pixel_ratio"] = g.devicePixelRatio;
  const heap = g.performance?.memory?.usedJSHeapSize;
  if (heap !== undefined) out["heap.used_mb"] = round(heap / 2 ** 20);
  return out;
}

const round = (ms: number) => Math.round(ms * 100) / 100;

/** Percentiles of `h` as `<name>.*` attributes. */
function stats(out: Attributes, name: string, h: Histogram): void {
  if (h.count === 0) return;
  out[`${name}.p50_ms`] = round(h.quantile(0.5));
  out[`${name}.p95_ms`] = round(h.quantile(0.95));
  out[`${name}.p99_ms`] = round(h.quantile(0.99));
  out[`${name}.max_ms`] = round(h.max);
  out[`${name}.count`] = h.count;
}

/**
 * The frame loop's telemetry: each drawn frame is timed as `frame`, its gap
 * from the previous one as `frame.interval`, and each window becomes one
 * `frame.window` span.
 */
export function frameWindows(
  tracer: Tracer,
  rec: FrameRecorder,
  context: FrameContext,
  windowMs = WINDOW_MS,
): FrameTelemetry {
  const blocking = observeBlocking();
  let windowStart = rec.now();
  let view: string | undefined;
  let last: number | undefined;
  let aircraft = 0;

  const wall = (ms: number) => performance.timeOrigin + ms;
  function flush(end: number) {
    const frames = rec.phases[FRAME].count;
    if (frames > 0 && view !== undefined) {
      const attributes: Attributes = {
        view,
        aircraft,
        frames,
        "frames.dropped": rec.dropped,
        ...screenAttributes(),
        ...blocking?.take(),
      };
      PHASES.forEach((name, i) => stats(attributes, name, rec.phases[i]));
      stats(attributes, "frame.interval", rec.interval);
      tracer
        .startSpan("frame.window", {
          root: true,
          startTime: wall(windowStart),
          attributes,
        })
        .end(wall(end));
    } else blocking?.take();
    rec.reset();
    windowStart = end;
    aircraft = 0;
  }

  // A hidden page draws no frames: end the window, and do not count the
  // pause as one long frame interval.
  const onHidden = () => {
    if (document.visibilityState !== "hidden") return;
    flush(rec.now());
    last = undefined;
  };
  if (typeof document !== "undefined")
    document.addEventListener("visibilitychange", onHidden);

  return {
    frame(now, draw) {
      const shown = context.view();
      if (view !== shown || now - windowStart >= windowMs) {
        flush(now);
        view = shown;
      }
      if (last !== undefined) {
        const gap = now - last;
        rec.interval.add(gap);
        if (gap > DROPPED_MS) rec.dropped++;
      }
      last = now;
      aircraft = Math.max(aircraft, context.aircraft());
      rec.begin(FRAME);
      try {
        return draw();
      } finally {
        rec.end();
      }
    },
    stop() {
      flush(rec.now());
      blocking?.stop();
      if (typeof document !== "undefined")
        document.removeEventListener("visibilitychange", onHidden);
    },
  };
}
