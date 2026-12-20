// Traced live ports: one trace per poll.
//
//   live.poll                  bbox, since; then result, epoch, rows
//                              (the first poll: a child of page.load)
//   ├ GET /api/v1/live         (the traced Fetch) → the server's spans
//   ├ clock.observe
//   ├ store.apply              upserted, removed
//   ├ model.ingest
//   └ rebuild
//
// A poll is two port calls: `api.live` sends the request, then the poller
// hands the result to `onPoll`. The `live.poll` span opens in the first and
// closes in the second. The poller sends one request at a time, so one open
// span is enough.
import {
  context,
  SpanStatusCode,
  trace,
  type Span,
  type Tracer,
} from "@opentelemetry/api";
import type { LivePorts, PollSteps } from "../data/live/source.ts";
import type { PageLoad } from "./firstload.ts";

/**
 * `ports`, with a span around each call. With `pageLoad`, the first poll
 * joins that trace, and the first `ready` the source publishes ends it.
 */
export function tracedLivePorts(
  tracer: Tracer,
  ports: LivePorts,
  pageLoad?: PageLoad,
): LivePorts {
  let open: Span | undefined;
  let firstPoll = pageLoad;
  const step = <T>(
    name: string,
    run: () => T,
    done?: (span: Span, value: T) => void,
  ): T =>
    tracer.startActiveSpan(name, (span) => {
      try {
        const value = run();
        done?.(span, value);
        return value;
      } finally {
        span.end();
      }
    });
  const steps: PollSteps = {
    observeClock: (body, sentS, receivedS) =>
      step("clock.observe", () =>
        ports.steps.observeClock(body, sentS, receivedS),
      ),
    applyStore: (body) =>
      step(
        "store.apply",
        () => ports.steps.applyStore(body),
        (span, change) => {
          span.setAttribute("upserted", change.upserted.length);
          span.setAttribute("removed", change.removed.length);
        },
      ),
    ingestModel: (change, serverTime) =>
      step("model.ingest", () => ports.steps.ingestModel(change, serverTime)),
    rebuild: () => step("rebuild", () => ports.steps.rebuild()),
  };
  return {
    api: {
      live: (request = {}) => {
        open?.end(); // A poll whose result never arrived.
        const parent = firstPoll;
        firstPoll = undefined;
        const span = tracer.startSpan(
          "live.poll",
          {
            root: !parent,
            attributes: {
              bbox: request.bbox ?? "world",
              ...(request.since === undefined ? {} : { since: request.since }),
            },
          },
          parent?.context,
        );
        open = span;
        return context.with(trace.setSpan(context.active(), span), () =>
          ports.api.live(request),
        );
      },
    },
    onPoll: (e) => {
      const span = open;
      open = undefined;
      if (!span) return ports.onPoll(e);
      span.setAttribute("result", e.kind);
      if (e.kind === "data") {
        span.setAttribute("epoch", e.body.epoch);
        span.setAttribute("full", e.body.full);
        span.setAttribute("rows", e.body.upd.id.length);
      }
      if (e.kind === "failure") span.setStatus({ code: SpanStatusCode.ERROR });
      try {
        context.with(trace.setSpan(context.active(), span), () =>
          ports.onPoll(e),
        );
      } finally {
        span.end();
      }
    },
    steps,
    // Per frame: measured, not traced (frames.ts).
    drawStates: ports.drawStates,
    workerDraw: ports.workerDraw,
    publish: (state) => {
      ports.publish(state);
      if (state.ready) pageLoad?.end(true);
    },
  };
}
