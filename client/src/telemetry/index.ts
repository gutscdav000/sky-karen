// Browser tracing, off unless the page URL has `?trace=1`. This file stays in
// the main bundle and is tiny; the OpenTelemetry SDK is a separate chunk that
// loads only when tracing is on. See docs/opentelemetry.md.
import type { Fetch } from "../api/client.ts";
import type { LivePorts } from "../data/live/source.ts";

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
   * to the first up-to-date aircraft drawn.
   */
  live(ports: LivePorts): LivePorts;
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
