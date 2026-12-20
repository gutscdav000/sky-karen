// The first-load trace: from navigation to the first up-to-date aircraft drawn.
//
//   page.load                ready, url.path
//   ├ document               the HTML request (Navigation Timing)
//   ├ tracing.load           loading this SDK chunk: tracing's own cost
//   └ live.poll              the first poll (see live.ts), with the server's spans
//
// `page.load` starts at the navigation, before any script ran: its start and
// the `document` span come from the browser's timing entries. The traced live
// ports end it when the source first publishes `ready`. A load that never gets
// there ends after GIVE_UP_MS with `ready = false`, so it is still exported.
import { context, trace, type Context, type Tracer } from "@opentelemetry/api";

export const GIVE_UP_MS = 120_000;

/** A span on `performance.now()` times, in milliseconds since the navigation. */
export interface Interval {
  startMs: number;
  endMs: number;
}

export interface PageLoad {
  /** The context to start the first poll in, as a child of `page.load`. */
  readonly context: Context;
  /** Ends `page.load`; later calls do nothing. */
  end(ready: boolean): void;
}

/** Wall-clock milliseconds for a `performance.now()` time. */
const wall = (ms: number) => performance.timeOrigin + ms;

/**
 * Starts `page.load` back at the navigation of page `path`; `sdk` is when
 * tracing loaded.
 */
export function startPageLoad(
  tracer: Tracer,
  path: string,
  sdk: Interval,
  timer: Pick<typeof globalThis, "setTimeout" | "clearTimeout"> = globalThis,
): PageLoad {
  const span = tracer.startSpan("page.load", {
    root: true,
    startTime: wall(0),
    attributes: { "url.path": path },
  });
  const ctx = trace.setSpan(context.active(), span);
  const child = (name: string, { startMs, endMs }: Interval) =>
    tracer.startSpan(name, { startTime: wall(startMs) }, ctx).end(wall(endMs));
  const nav = performance.getEntriesByType("navigation")[0] as
    PerformanceNavigationTiming | undefined;
  if (nav && nav.responseEnd > 0)
    child("document", { startMs: nav.fetchStart, endMs: nav.responseEnd });
  child("tracing.load", sdk);

  let open = true;
  const end = (ready: boolean) => {
    if (!open) return;
    open = false;
    timer.clearTimeout(giveUp);
    span.setAttribute("ready", ready);
    span.end();
  };
  const giveUp = timer.setTimeout(() => end(false), GIVE_UP_MS);
  return { context: ctx, end };
}
