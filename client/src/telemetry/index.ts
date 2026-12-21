// Browser tracing, off unless the page URL has `?trace=1`. This file stays in
// the main bundle and is tiny; the OpenTelemetry SDK is a separate chunk that
// loads only when tracing is on. See docs/opentelemetry.md.
import type { Fetch } from "../api/client.ts";
import type { LivePorts } from "../data/live/source.ts";
import type { SceneSteps } from "../rendering/scene.ts";

/** What the frame telemetry reads from the app each frame. */
export interface FrameContext {
  /** What the camera shows: globe, region, map or chase. */
  view(): string;
  /** How many aircraft the scene draws from. */
  aircraft(): number;
  /**
   * Benchmark mode: the fleet × phase being measured, or undefined between
   * phases. While set, a window lasts exactly one segment.
   */
  segment?(): FrameSegment | undefined;
  /** The frame rate in effect: the URL's choice, and whether it is capped now. */
  rate?(): { readonly mode: string; readonly capped: boolean };
  /**
   * Where the motion model runs (`main`, `worker`, or `wasm`: the worker
   * with the WebAssembly kernel); undefined without one.
   */
  motion?(): string | undefined;
}

/** One measured part of a benchmark run (see frames.ts). */
export interface FrameSegment {
  /** Added to the segment's `bench.phase` span. */
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
  /** Receives the segment's summary: the span's attributes. */
  done(summary: Record<string, string | number | boolean>): void;
}

/** The frame loop's adapter: times each drawn frame (see frames.ts). */
export interface FrameTelemetry {
  /** Runs `draw`, one drawn frame at rAF time `now`, and returns its result. */
  frame<R>(now: number, draw: () => R): R;
  /** Sends the last window and stops observing. */
  stop(): void;
}

/**
 * The traced adapters. Each takes a port's real adapter and returns one that
 * forwards every call unchanged, adding a span around it.
 */
export interface Tracing {
  /** Spans each request; adds `traceparent` to /api/v1 requests. */
  fetch(inner: Fetch): Fetch;
  /**
   * One trace per live poll: the request, then each stage of applying it.
   * The first live source also traces the first load, from the navigation
   * to the first up-to-date aircraft drawn. The motion model's per-frame
   * run (`drawStates`) and the worker's draw time (`workerDraw`) are
   * measured with the frame stages.
   */
  live(ports: LivePorts): LivePorts;
  /** Times each stage of drawing a frame. */
  scene(steps: SceneSteps): SceneSteps;
  /** Times each drawn frame and sends a `frame.window` span per window. */
  frames(context: FrameContext): FrameTelemetry;
}

/** `?trace=1` (or a bare `?trace`) turns tracing on; `?trace=0` leaves it off. */
export function tracingWanted(search: string): boolean {
  const value = new URLSearchParams(search).get("trace");
  return value !== null && value !== "0" && value !== "false";
}

/** Loads the SDK chunk and starts exporting to the server's span relay. */
export async function loadTracing(): Promise<Tracing> {
  const start = performance.now();
  const { startTracing } = await import("./otel.ts");
  return startTracing(start);
}
