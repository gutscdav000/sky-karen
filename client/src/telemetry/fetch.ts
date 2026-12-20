// A traced Fetch: one client span per request. Requests to the API carry a
// W3C `traceparent` header, so the server's spans join the browser's trace.
//
// The request span ends when the headers arrive. Reading the body is the
// caller's work, done later through `json()`; the response this adapter
// returns traces that too, as two spans beside the request:
//
//   live.poll (or whatever span made the request)
//   ├ GET /api/v1/live    until the headers
//   ├ body.read           downloading the body; bytes
//   └ body.parse          JSON.parse
import {
  context,
  SpanKind,
  SpanStatusCode,
  type Context,
  type Span,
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
    // The body spans are siblings of the request span, under its parent.
    const parent = context.active();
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
          return tracedBody(tracer, parent, response);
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

/**
 * `response`, unchanged but for `json()`: it reads the text and parses it as
 * two spans under `parent`. `Response.json()` does the same work; splitting
 * it shows download time apart from parse time.
 */
export function tracedBody(
  tracer: Tracer,
  parent: Context,
  response: Response,
): Response {
  const json = async (): Promise<unknown> => {
    const text = await spanned(tracer, "body.read", parent, (span) =>
      response.text().then((text) => {
        span.setAttribute("body.chars", text.length);
        return text;
      }),
    );
    return spanned(tracer, "body.parse", parent, () => JSON.parse(text));
  };
  return new Proxy(response, {
    get(target, key) {
      if (key === "json") return json;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** Runs `work` in a span under `parent`; a throw marks the span an error. */
async function spanned<T>(
  tracer: Tracer,
  name: string,
  parent: Context,
  work: (span: Span) => T | Promise<T>,
): Promise<T> {
  const span = tracer.startSpan(name, {}, parent);
  try {
    return await work(span);
  } catch (error) {
    span.recordException(error as Error);
    span.setStatus({ code: SpanStatusCode.ERROR });
    throw error;
  } finally {
    span.end();
  }
}
