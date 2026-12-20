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

/**
 * The server relays these to the OTLP endpoint with its own credentials:
 * nothing secret is in the page.
 */
const RELAY_URL = "/api/otel/v1/traces";

/** Starts a provider that batches spans to the relay; returns the traced adapters. */
export function startTracing(): Tracing {
  // Keeps the active span across synchronous calls, so a span started
  // inside another becomes its child. No zone.js: async code passes context
  // explicitly where it matters.
  context.setGlobalContextManager(new StackContextManager().enable());
  const provider = new TracerProvider({
    resource: resourceFromAttributes({ "service.name": "sky-karen-client" }),
    spanProcessors: [
      new BatchSpanProcessor({
        exporter: new OTLPTraceExporter({ url: RELAY_URL }),
      }),
    ],
  });
  return tracingWith(provider.getTracer("sky-karen-client"));
}

/** The traced adapters on `tracer`. */
export function tracingWith(tracer: Tracer): Tracing {
  return {
    fetch: (inner) => tracedFetch(tracer, inner),
    live: (ports) => tracedLivePorts(tracer, ports),
  };
}
