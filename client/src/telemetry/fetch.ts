// A traced Fetch: one client span per request. Requests to the API carry a
// W3C `traceparent` header, so the server's spans join the browser's trace.
import {
  context,
  SpanKind,
  SpanStatusCode,
  type Tracer,
} from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import type { Fetch } from "../api/client.ts";

/** Only our own API gets the header; it means nothing to anyone else. */
const PROPAGATE_TO = "/api/v1/";

const propagator = new W3CTraceContextPropagator();

/**
 * The span name: method and path, with an aircraft address replaced by
 * `{icao24}`, as the server names its routes.
 */
export function spanName(method: string, url: string): string {
  const path = new URL(url, "http://page.invalid").pathname.replace(
    /\/aircraft\/[^/]+/,
    "/aircraft/{icao24}",
  );
  return `${method} ${path}`;
}

/**
 * `inner`, with a span around each request. The span ends when the response
 * headers arrive; reading the body is the caller's work.
 */
export function tracedFetch(tracer: Tracer, inner: Fetch): Fetch {
  return (url, init) => {
    const method = (init?.method ?? "GET").toUpperCase();
    return tracer.startActiveSpan(
      spanName(method, url),
      {
        kind: SpanKind.CLIENT,
        attributes: { "http.request.method": method, "url.full": url },
      },
      async (span) => {
        // The callback runs synchronously up to its first await, so the
        // active context is still this span here.
        const headers = { ...(init?.headers as Record<string, string>) };
        if (
          new URL(url, "http://page.invalid").pathname.startsWith(PROPAGATE_TO)
        )
          propagator.inject(context.active(), headers, {
            set: (carrier, key, value) => {
              carrier[key] = value;
            },
          });
        try {
          const response = await inner(url, { ...init, headers });
          span.setAttribute("http.response.status_code", response.status);
          if (response.status >= 500)
            span.setStatus({ code: SpanStatusCode.ERROR });
          return response;
        } catch (error) {
          span.recordException(error as Error);
          span.setStatus({ code: SpanStatusCode.ERROR });
          throw error;
        } finally {
          span.end();
        }
      },
    );
  };
}
