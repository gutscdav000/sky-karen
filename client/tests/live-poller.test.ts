import { describe, expect, test } from "vitest";
import { ApiClient, type Fetch } from "../src/api/client.ts";
import {
  DEFAULT_POLLER_TIMING,
  LivePoller,
  backoffS,
  formatBBox,
  type PollEvent,
} from "../src/data/live/poller.ts";
import type { Focus } from "../src/domain/source.ts";
import full from "../../contracts/fixtures/v1/live-full.json";
import delta from "../../contracts/fixtures/v1/live-delta.json";
import budget from "../../contracts/fixtures/v1/error-budget_exhausted.json";
import badRequest from "../../contracts/fixtures/v1/error-bad_request.json";

const json = (
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
) => new Response(JSON.stringify(body), { status, headers });

function setup(
  responses: (() => Response | Promise<Response>)[],
  focus: Focus = { bbox: null, sel: null },
) {
  const urls: string[] = [];
  const etags: (string | null)[] = [];
  const fetch: Fetch = async (url, init) => {
    urls.push(url);
    etags.push(new Headers(init?.headers).get("If-None-Match"));
    const next = responses.shift();
    if (!next) throw new Error("no more responses");
    return next();
  };
  const events: PollEvent[] = [];
  const view = { focus };
  const poller = new LivePoller(
    new ApiClient("/api/v1", fetch),
    () => view.focus,
    (e) => events.push(e),
    {
      now: () => 1000,
    },
  );
  return { poller, urls, etags, events, view };
}

describe("LivePoller", () => {
  test("waits next_poll_s, then asks for a delta with since and If-None-Match", async () => {
    const s = setup([
      () => json(full, 200, { ETag: '"a"' }),
      () => new Response(null, { status: 304 }),
      () => json(delta, 200, { ETag: '"b"' }),
    ]);
    expect(await s.poller.pollOnce()).toBe(full.next_poll_s);
    expect(s.urls[0]).toBe("/api/v1/live");
    expect(await s.poller.pollOnce()).toBe(full.next_poll_s);
    expect(s.urls[1]).toBe(`/api/v1/live?since=${full.epoch}`);
    expect(s.etags[1]).toBe('"a"');
    expect(s.events.map((e) => e.kind)).toEqual(["data", "not-modified"]);
    await s.poller.pollOnce();
    expect(s.urls[2]).toBe(`/api/v1/live?since=${full.epoch}`);
    await expect(s.poller.pollOnce()).resolves.toBeGreaterThan(0); // network failure: no responses left
    expect(s.urls[3]).toBe(`/api/v1/live?since=${delta.epoch}`);
    expect(s.etags[3]).toBe('"b"');
  });

  test("backs off exponentially, honours retry_after_s, and resets after success", async () => {
    const s = setup([
      () => Promise.reject(new TypeError("offline")),
      () => Promise.reject(new TypeError("offline")),
      () => json(budget, 503),
      () => json(full),
      () => Promise.reject(new TypeError("offline")),
    ]);
    expect(await s.poller.pollOnce()).toBe(2);
    expect(await s.poller.pollOnce()).toBe(4);
    expect(await s.poller.pollOnce()).toBe(budget.error.retry_after_s);
    expect(await s.poller.pollOnce()).toBe(full.next_poll_s);
    expect(await s.poller.pollOnce()).toBe(2);
    const failure = s.events[2];
    expect(failure).toMatchObject({
      kind: "failure",
      retryInS: budget.error.retry_after_s,
    });
    expect(backoffS(10, DEFAULT_POLLER_TIMING)).toBe(60);
  });

  test("a 400 drops since, and a new view or selection asks for a full snapshot", async () => {
    const s = setup([
      () => json(full),
      () => json(badRequest, 400),
      () => json(full),
      () => json(full),
    ]);
    await s.poller.pollOnce();
    await s.poller.pollOnce();
    expect(s.urls[1]).toBe(`/api/v1/live?since=${full.epoch}`);
    await s.poller.pollOnce();
    expect(s.urls[2]).toBe("/api/v1/live");
    s.view.focus = { bbox: [5.8, 47.2, 15.1, 55.1], sel: "3c6444" };
    await s.poller.pollOnce();
    expect(s.urls[3]).toBe(
      "/api/v1/live?bbox=5.80%2C47.20%2C15.10%2C55.10&sel=3c6444",
    );
  });

  test("start polls at once and schedules the next poll; stop cancels it", async () => {
    const timers: number[] = [];
    let cleared = 0;
    const poller = new LivePoller(
      new ApiClient("/api/v1", async () => json(full)),
      () => ({ bbox: null, sel: null }),
      () => {},
      { timer: { set: (_fn, ms) => timers.push(ms), clear: () => cleared++ } },
    );
    poller.start();
    await new Promise((r) => setTimeout(r, 0));
    expect(timers).toEqual([full.next_poll_s * 1000]);
    poller.stop();
    expect(cleared).toBe(1);
  });

  test("formatBBox matches the contract pattern", () => {
    const value = formatBBox([-0.001, -47.2, 15.123456, 55]);
    expect(value).toBe("-0.00,-47.20,15.12,55.00");
    expect(value).toMatch(
      /^-?\d+(\.\d+)?,-?\d+(\.\d+)?,-?\d+(\.\d+)?,-?\d+(\.\d+)?$/,
    );
  });
});
