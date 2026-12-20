import { afterEach, beforeAll, test } from "vitest";
import assert from "node:assert/strict";
import { context } from "@opentelemetry/api";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  StackContextManager,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import type { Fetch, LiveResult } from "../src/api/client.ts";
import type { LivePorts } from "../src/data/live/source.ts";
import { MotionModel } from "../src/motion/index.ts";
import type { PollEvent } from "../src/data/live/poller.ts";
import type { LiveChange } from "../src/data/live/store.ts";
import { spanName, tracedFetch } from "../src/telemetry/fetch.ts";
import { tracedLivePorts } from "../src/telemetry/live.ts";
import { GIVE_UP_MS, startPageLoad } from "../src/telemetry/firstload.ts";
import type { FeedState } from "../src/domain/source.ts";
import { tracingWanted } from "../src/telemetry/index.ts";

const exporter = new InMemorySpanExporter();
const tracer = new TracerProvider({
  spanProcessors: [new SimpleSpanProcessor({ exporter })],
}).getTracer("test");

beforeAll(() => {
  context.setGlobalContextManager(new StackContextManager().enable());
});
afterEach(() => exporter.reset());

const spans = () => exporter.getFinishedSpans();
const named = (name: string) => {
  const span = spans().find((s) => s.name === name);
  assert.ok(span, `no span ${name} in ${spans().map((s) => s.name)}`);
  return span;
};

/** A Fetch that records the headers it was given. */
function recordingFetch(status = 200) {
  const sent: Record<string, string>[] = [];
  const fetch: Fetch = (_url, init) => {
    sent.push({ ...(init?.headers as Record<string, string>) });
    return Promise.resolve(new Response("{}", { status }));
  };
  return { fetch, sent };
}

test("tracingWanted reads the trace flag", () => {
  assert.equal(tracingWanted(""), false);
  assert.equal(tracingWanted("?trace"), true);
  assert.equal(tracingWanted("?trace=1"), true);
  assert.equal(tracingWanted("?trace=0"), false);
  assert.equal(tracingWanted("?trace=false"), false);
});

test("spanName templates the aircraft address", () => {
  assert.equal(spanName("GET", "/api/v1/live?bbox=1"), "GET /api/v1/live");
  assert.equal(
    spanName("GET", "/api/v1/aircraft/abc123/trace"),
    "GET /api/v1/aircraft/{icao24}/trace",
  );
});

test("tracedFetch sends traceparent to the API only", async () => {
  const { fetch, sent } = recordingFetch();
  const traced = tracedFetch(tracer, fetch);
  await traced("/api/v1/live", { headers: { Accept: "application/json" } });
  await traced("/fixtures/live.json");
  assert.equal(sent[0]!.Accept, "application/json");
  const span = named("GET /api/v1/live");
  assert.equal(
    sent[0]!.traceparent,
    `00-${span.spanContext().traceId}-${span.spanContext().spanId}-01`,
  );
  assert.equal(span.attributes["http.response.status_code"], 200);
  assert.equal(sent[1]!.traceparent, undefined);
});

test("json() reads and parses the body in spans beside the request", async () => {
  const body = JSON.stringify({ epoch: 3, rows: [1, 2] });
  const inner: Fetch = () =>
    Promise.resolve(
      new Response(body, { headers: { ETag: '"e3"' }, status: 200 }),
    );
  const response = await tracer.startActiveSpan("live.poll", async (poll) => {
    const r = await tracedFetch(tracer, inner)("/api/v1/live");
    const parsed = await r.json();
    poll.end();
    return { r, parsed };
  });
  assert.deepEqual(response.parsed, { epoch: 3, rows: [1, 2] });
  assert.equal(response.r.status, 200);
  assert.equal(response.r.ok, true);
  assert.equal(response.r.headers.get("ETag"), '"e3"');
  const poll = named("live.poll").spanContext().spanId;
  for (const name of ["GET /api/v1/live", "body.read", "body.parse"])
    assert.equal(named(name).parentSpanContext?.spanId, poll, name);
  assert.equal(named("body.read").attributes["body.chars"], body.length);
});

test("a body that is not JSON marks body.parse an error and still throws", async () => {
  const inner: Fetch = () => Promise.resolve(new Response("<html>"));
  const r = await tracedFetch(tracer, inner)("/api/v1/live");
  await assert.rejects(() => r.json(), SyntaxError);
  assert.equal(named("body.parse").status.code, 2);
});

test("tracedFetch marks a 5xx as an error", async () => {
  await tracedFetch(tracer, recordingFetch(503).fetch)("/api/v1/live");
  assert.equal(named("GET /api/v1/live").status.code, 2);
});

function fakePorts(fetch: Fetch, calls: string[]): LivePorts {
  const change: LiveChange = { full: true, upserted: [], removed: ["a"] };
  return {
    api: {
      live: async (): Promise<LiveResult> => {
        await fetch("/api/v1/live");
        return { kind: "not-modified" } as LiveResult;
      },
    },
    onPoll: () => calls.push("onPoll"),
    steps: {
      observeClock: () => void calls.push("observeClock"),
      applyStore: () => (calls.push("applyStore"), change),
      ingestModel: () => void calls.push("ingestModel"),
      rebuild: () => void calls.push("rebuild"),
    },
    publish: (state) => void calls.push(`publish ready=${state.ready}`),
    drawStates: () => new MotionModel().draw(0),
    workerDraw: () => void calls.push("workerDraw"),
  };
}

const feed = (ready: boolean): FeedState => ({
  status: "ok",
  attribution: [],
  ready,
});

/** A timer that runs only when told to. */
function manualTimer() {
  let pending: (() => void) | undefined;
  return {
    timer: {
      setTimeout: (fn: () => void) => ((pending = fn), 1),
      clearTimeout: () => (pending = undefined),
    } as unknown as Pick<typeof globalThis, "setTimeout" | "clearTimeout">,
    fire: () => pending?.(),
    get pending() {
      return pending !== undefined;
    },
  };
}

test("the first poll joins page.load, which ends at the first ready", async () => {
  const calls: string[] = [];
  const { timer } = manualTimer();
  const load = startPageLoad(tracer, "/", { startMs: 10, endMs: 30 }, timer);
  const traced = tracedLivePorts(
    tracer,
    fakePorts(tracedFetch(tracer, recordingFetch().fetch), calls),
    load,
  );
  await traced.api.live({});
  traced.onPoll({ kind: "not-modified" });
  await traced.api.live({});
  traced.onPoll({ kind: "not-modified" });
  traced.publish(feed(false));
  assert.equal(
    spans().filter((s) => s.name === "page.load").length,
    0,
    "page.load ended before ready",
  );
  traced.publish(feed(true));
  traced.publish(feed(true));
  assert.deepEqual(calls.slice(-3), [
    "publish ready=false",
    "publish ready=true",
    "publish ready=true",
  ]);

  const page = named("page.load");
  assert.equal(page.parentSpanContext, undefined);
  assert.equal(page.attributes.ready, true);
  assert.equal(page.attributes["url.path"], "/");
  const sdk = named("tracing.load");
  assert.equal(sdk.parentSpanContext?.spanId, page.spanContext().spanId);
  assert.equal(sdk.duration[0] * 1e3 + sdk.duration[1] / 1e6, 20);
  const [first, second] = spans().filter((s) => s.name === "live.poll");
  assert.equal(first!.parentSpanContext?.spanId, page.spanContext().spanId);
  assert.equal(second!.parentSpanContext, undefined, "later polls are roots");
  assert.notEqual(second!.spanContext().traceId, page.spanContext().traceId);
});

test("a load that never gets ready ends after the give-up time", () => {
  const t = manualTimer();
  startPageLoad(tracer, "/", { startMs: 0, endMs: 1 }, t.timer);
  assert.ok(t.pending, `no give-up timer (${GIVE_UP_MS} ms)`);
  t.fire();
  assert.equal(named("page.load").attributes.ready, false);
});

test("one poll is one trace: onPoll's steps are children of live.poll", async () => {
  const calls: string[] = [];
  // The real onPoll runs the steps through the (traced) ports; so does this one.
  let traced: LivePorts | undefined;
  const ports = fakePorts(recordingFetch().fetch, calls);
  traced = tracedLivePorts(tracer, {
    ...ports,
    onPoll: () => {
      traced!.steps.observeClock({} as never, 0, 0);
      traced!.steps.applyStore({} as never);
      traced!.steps.ingestModel({} as never, 0);
      traced!.steps.rebuild();
    },
  });
  await traced.api.live({ bbox: "1,2,3,4" });
  traced.onPoll({
    kind: "data",
    body: { epoch: 7, full: true, upd: { id: ["a", "b"] } },
    sentS: 0,
    receivedS: 0,
  } as unknown as PollEvent);

  assert.deepEqual(calls, [
    "observeClock",
    "applyStore",
    "ingestModel",
    "rebuild",
  ]);
  const poll = named("live.poll");
  assert.equal(poll.parentSpanContext, undefined);
  assert.equal(poll.attributes.bbox, "1,2,3,4");
  assert.equal(poll.attributes.epoch, 7);
  assert.equal(poll.attributes.rows, 2);
  for (const name of [
    "clock.observe",
    "store.apply",
    "model.ingest",
    "rebuild",
  ])
    assert.equal(
      named(name).parentSpanContext?.spanId,
      poll.spanContext().spanId,
    );
  assert.equal(named("store.apply").attributes.removed, 1);
});

test("the traced fetch is a child of live.poll", async () => {
  const traced = tracedLivePorts(
    tracer,
    fakePorts(tracedFetch(tracer, recordingFetch().fetch), []),
  );
  await traced.api.live({});
  traced.onPoll({ kind: "not-modified" });
  const poll = named("live.poll");
  assert.equal(poll.attributes.result, "not-modified");
  const get = named("GET /api/v1/live");
  assert.equal(get.parentSpanContext?.spanId, poll.spanContext().spanId);
});
