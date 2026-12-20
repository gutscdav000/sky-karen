// The OpenTelemetry SDK setup. Loaded only when tracing is on.
import { context, type Tracer } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  BatchSpanProcessor,
  StackContextManager,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import type { Tracing } from "./index.ts";
import { tracedFetch } from "./fetch.ts";
import { tracedLivePorts } from "./live.ts";
import { startPageLoad, type Interval } from "./firstload.ts";
import {
  FrameRecorder,
  frameWindows,
  measuredDrawStates,
  measuredSceneSteps,
  measuredWorkerDraw,
} from "./frames.ts";

/**
 * The server relays these to the OTLP endpoint with its own credentials:
 * nothing secret is in the page.
 */
const RELAY_URL = "/api/relay"; // RELAY_PATH in server/src/telemetry/relay.rs

/**
 * Starts a provider that batches spans to the relay; returns the traced
 * adapters. `loadStartMs` is when the page began to load this chunk.
 */
export function startTracing(loadStartMs: number): Tracing {
  // Keeps the active span across synchronous calls, so a span started
  // inside another becomes its child. No zone.js: async code passes context
  // explicitly where it matters.
  context.setGlobalContextManager(new StackContextManager().enable());
  const provider = new TracerProvider({
    resource: resourceFromAttributes(clientResource(location.search)),
    spanProcessors: [
      new BatchSpanProcessor({
        exporter: new OTLPTraceExporter({ url: RELAY_URL }),
      }),
    ],
  });
  return tracingWith(provider.getTracer("sky-karen-client"), {
    startMs: loadStartMs,
    endMs: performance.now(),
  });
}

/**
 * The traced adapters on `tracer`. The first live source also gets the
 * first-load trace, back to the navigation; `sdk` is when tracing loaded.
 */
export function tracingWith(tracer: Tracer, sdk: Interval): Tracing {
  let firstSource = true;
  // One recorder: the motion model runs inside the scene's first stage.
  const frames = new FrameRecorder();
  return {
    fetch: (inner) => tracedFetch(tracer, inner),
    live: (ports) => {
      const pageLoad = firstSource
        ? startPageLoad(tracer, location.pathname, sdk)
        : undefined;
      firstSource = false;
      const traced = tracedLivePorts(tracer, ports, pageLoad);
      return {
        ...traced,
        drawStates: measuredDrawStates(frames, traced.drawStates),
        workerDraw: measuredWorkerDraw(frames, traced.workerDraw),
      };
    },
    scene: (steps) => measuredSceneSteps(frames, steps),
    frames: (context) => frameWindows(tracer, frames, context),
  };
}

/**
 * Who sends these spans: the build, an optional `?label=` to tell runs apart
 * (for example `?trace=1&label=phone-worker`), and the browser.
 */
export function clientResource(
  search: string,
): Record<string, string | boolean> {
  const label = new URLSearchParams(search).get("label");
  const nav = globalThis.navigator as
    (Navigator & { userAgentData?: { mobile: boolean } }) | undefined;
  return {
    "service.name": "sky-karen-client",
    "service.version": import.meta.env.VITE_COMMIT || "dev",
    ...(label ? { "app.label": label } : {}),
    ...(nav
      ? {
          "user_agent.original": nav.userAgent,
          "browser.mobile":
            nav.userAgentData?.mobile ??
            /Mobi|Android|iPhone/.test(nav.userAgent),
        }
      : {}),
  };
}
