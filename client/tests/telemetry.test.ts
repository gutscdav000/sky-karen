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
import type { PollEvent } from "../src/data/live/poller.ts";
import type { LiveChange } from "../src/data/live/store.ts";
import { spanName, tracedFetch } from "../src/telemetry/fetch.ts";
import { tracedLivePorts } from "../src/telemetry/live.ts";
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
  };
}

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
