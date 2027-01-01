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
      timing: { random: () => 1 },
    },
  );
  return { poller, urls, etags, events, view };
}

/**
 * A fake clock and timer: `advance` runs the timers that come due. `random`
 * 0 is the shortest retry wait (exactly a `Retry-After`), 1 the whole backoff.
 */
function clocked(
  responses: ((signal?: AbortSignal) => Response | Promise<Response>)[],
  onEvent: (e: PollEvent) => void = () => {},
  random = 0,
) {
  let nowS = 1000;
  const pending = new Map<number, { at: number; fn: () => void }>();
  let next = 0;
  const urls: string[] = [];
  const etags: (string | null)[] = [];
  const view: { focus: Focus } = { focus: { bbox: null, sel: null } };
  const poller = new LivePoller(
    new ApiClient("/api/v1", async (url, init) => {
      urls.push(url);
      etags.push(new Headers(init?.headers).get("If-None-Match"));
      const r = responses.shift();
      if (!r) throw new Error("no more responses");
      return r(init?.signal ?? undefined);
    }),
    () => view.focus,
    onEvent,
    {
      now: () => nowS,
      timing: { random: () => random },
      timer: {
        set: (fn, ms) => {
          pending.set(++next, { at: nowS + ms / 1000, fn });
          return next;
        },
        clear: (h) => void pending.delete(h as number),
      },
    },
  );
  const settle = () => new Promise((r) => setTimeout(r, 0));
  async function advance(s: number) {
    const end = nowS + s;
    for (;;) {
      const due = [...pending].filter(([, t]) => t.at <= end);
      if (!due.length) break;
      const [h, t] = due.reduce((a, b) => (b[1].at < a[1].at ? b : a));
      pending.delete(h);
      nowS = t.at;
      t.fn();
      await settle();
    }
    nowS = end;
  }
  /** Timers set and not yet run or cleared, request timeouts included. */
  const timers = () => pending.size;
  return { poller, urls, etags, view, advance, settle, timers };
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

  test("reports the box as sent, with two decimals", async () => {
    const s = setup([() => json(full), () => json(full)], {
      bbox: [-1.004, -1, 1, 0.364],
      sel: null,
    });
    await s.poller.pollOnce();
    expect(s.urls[0]).toContain("bbox=-1.00%2C-1.00%2C1.00%2C0.36");
    expect(s.events[0]).toMatchObject({ bbox: [-1, -1, 1, 0.36] });
    s.view.focus = { bbox: null, sel: null };
    await s.poller.pollOnce();
    expect(s.events[1]).toMatchObject({ bbox: null });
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
    // The jitter of the third backoff comes on top of Retry-After.
    expect(await s.poller.pollOnce()).toBe(budget.error.retry_after_s + 4);
    expect(await s.poller.pollOnce()).toBe(full.next_poll_s);
    expect(await s.poller.pollOnce()).toBe(2);
    const failure = s.events[2];
    expect(failure).toMatchObject({
      kind: "failure",
      retryInS: budget.error.retry_after_s + 4,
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
    // The request's timeout, cleared when the answer came, then the next poll.
    expect(timers).toEqual([
      DEFAULT_POLLER_TIMING.requestTimeoutS * 1000,
      full.next_poll_s * 1000,
    ]);
    expect(cleared).toBe(1);
    poller.stop();
    expect(cleared).toBe(2);
  });

  test("formatBBox matches the contract pattern", () => {
    const value = formatBBox([-0.001, -47.2, 15.123456, 55]);
    expect(value).toBe("-0.00,-47.20,15.12,55.00");
    expect(value).toMatch(
      /^-?\d+(\.\d+)?,-?\d+(\.\d+)?,-?\d+(\.\d+)?,-?\d+(\.\d+)?$/,
    );
  });

  describe("catching up after idle time (B-1)", () => {
    /** `full` with its server time `ageS` after its newest position. */
    const aged = (ageS: number, status = full.status) => ({
      ...full,
      status,
      server_time: Math.max(...full.upd.t) + ageS,
    });

    test("data older than one poll interval: ask again in 2 s, then 4, 8 … up to next_poll_s", async () => {
      const s = setup([
        () => json(aged(600)),
        () => new Response(null, { status: 304 }),
        () => json(aged(600)),
        () => json(aged(600)),
        () => json(aged(600)),
        () => json(aged(5)),
      ]);
      const waits = [];
      for (let i = 0; i < 6; i++) waits.push(await s.poller.pollOnce());
      expect(waits).toEqual([2, 4, 8, 16, 30, 30]);
    });

    test("a stale status asks again soon even with recent positions", async () => {
      const s = setup([() => json(aged(5, "stale")), () => json(aged(5))]);
      expect(await s.poller.pollOnce()).toBe(2);
      expect(await s.poller.pollOnce()).toBe(full.next_poll_s);
    });

    test("data within one poll interval waits the whole interval", async () => {
      const s = setup([() => json(aged(full.next_poll_s))]);
      expect(await s.poller.pollOnce()).toBe(full.next_poll_s);
    });

    test("a delta without rows keeps the age of the data it extends", async () => {
      const empty = Object.fromEntries(
        Object.keys(delta.upd).map((k) => [k, []]),
      );
      const quietDelta = (ageS: number) => ({
        ...delta,
        upd: empty,
        meta: {},
        rm: [],
        server_time: Math.max(...full.upd.t) + ageS,
      });
      const s = setup([() => json(aged(5)), () => json(quietDelta(400))]);
      expect(await s.poller.pollOnce()).toBe(full.next_poll_s);
      expect(await s.poller.pollOnce()).toBe(2);
    });

    test("Retry-After is never undercut", async () => {
      const s = setup([
        () => json(aged(600), 200, { "Retry-After": "7" }),
        () => json(aged(5), 200, { "Retry-After": "12" }),
      ]);
      expect(await s.poller.pollOnce()).toBe(7);
      expect(await s.poller.pollOnce()).toBe(12);
    });

    test("a new area starts the age over with its full snapshot", async () => {
      const s = setup([() => json(aged(600)), () => json(aged(5))]);
      expect(await s.poller.pollOnce()).toBe(2);
      s.view.focus = { bbox: [5.8, 47.2, 15.1, 55.1], sel: null };
      expect(await s.poller.pollOnce()).toBe(full.next_poll_s);
    });
  });

  describe("snapshot after a pause (B-4)", () => {
    test("asks for a full snapshot at once: no since, no If-None-Match", async () => {
      const s = clocked([
        () => json(full, 200, { ETag: '"a"' }),
        () => json(full, 200, { ETag: '"b"' }),
        () => json(delta),
      ]);
      s.poller.start();
      await s.settle();
      await s.advance(5);
      s.poller.snapshot();
      await s.advance(0);
      expect(s.urls).toEqual(["/api/v1/live", "/api/v1/live"]);
      expect(s.etags).toEqual([null, null]);
      // Then deltas again, a whole interval later.
      await s.advance(full.next_poll_s - 0.1);
      expect(s.urls).toHaveLength(2);
      await s.advance(0.1);
      expect(s.urls[2]).toBe(`/api/v1/live?since=${full.epoch}`);
      expect(s.etags[2]).toBe('"b"');
    });

    test("a snapshot request that fails is repeated as one", async () => {
      const s = clocked([
        () => json(full),
        () => Promise.reject(new TypeError("offline")),
        () => json(full),
      ]);
      s.poller.start();
      await s.settle();
      s.poller.snapshot();
      await s.advance(0);
      expect(s.urls).toHaveLength(2);
      await s.advance(DEFAULT_POLLER_TIMING.backoffBaseS);
      expect(s.urls).toEqual(["/api/v1/live", "/api/v1/live", "/api/v1/live"]);
    });

    test("during a request, the snapshot request follows it", async () => {
      let answer: (r: Response) => void = () => {};
      const s = clocked([
        () => json(full),
        () => new Promise<Response>((r) => (answer = r)),
        () => json(full),
      ]);
      s.poller.start();
      await s.settle();
      await s.advance(full.next_poll_s); // the delta request is under way
      expect(s.urls[1]).toBe(`/api/v1/live?since=${full.epoch}`);
      s.poller.snapshot();
      answer(json(delta));
      await s.settle();
      await s.settle();
      await s.advance(DEFAULT_POLLER_TIMING.refreshDebounceS);
      expect(s.urls[2]).toBe("/api/v1/live");
    });

    test("does not undercut a backoff, and does nothing when stopped", async () => {
      const s = clocked([() => json(budget, 503), () => json(full)]);
      s.poller.start();
      await s.settle();
      const retryS = budget.error.retry_after_s;
      s.poller.snapshot();
      await s.advance(retryS - 0.1);
      expect(s.urls).toHaveLength(1);
      await s.advance(0.1);
      expect(s.urls).toHaveLength(2);
      s.poller.stop();
      s.poller.snapshot();
      await s.advance(120);
      expect(s.urls).toHaveLength(2);
    });
  });

  describe("refresh after a view change (B-2)", () => {
    const ny: Focus = { bbox: [-80, 35, -70, 45], sel: null };

    test("polls the new box once the view has settled, not at the next scheduled poll", async () => {
      const s = clocked([() => json(full), () => json(full)]);
      s.poller.start();
      await s.settle();
      expect(s.urls).toEqual(["/api/v1/live"]);
      await s.advance(5);
      s.view.focus = ny;
      s.poller.refresh();
      await s.advance(0.39);
      expect(s.urls).toHaveLength(1);
      await s.advance(0.02);
      expect(s.urls).toHaveLength(2);
      expect(s.urls[1]).toContain("bbox=-80.00%2C35.00%2C-70.00%2C45.00");
      // The next poll comes a whole interval after this one.
      await s.advance(full.next_poll_s - 1);
      expect(s.urls).toHaveLength(2);
    });

    test("refreshes during a camera move make one request, after the move", async () => {
      const s = clocked([() => json(full), () => json(full)]);
      s.poller.start();
      await s.settle();
      for (let i = 0; i < 60; i++) {
        s.poller.refresh(); // one call per frame for a second
        await s.advance(1 / 60);
      }
      expect(s.urls).toHaveLength(1);
      await s.advance(0.4);
      expect(s.urls).toHaveLength(2);
    });

    test("a long move never postpones the scheduled poll", async () => {
      const s = clocked([() => json(full), () => json(full), () => json(full)]);
      s.poller.start();
      await s.settle();
      for (let t = 0; t < full.next_poll_s + 1; t += 0.2) {
        s.poller.refresh();
        await s.advance(0.2);
      }
      expect(s.urls).toHaveLength(2);
    });

    test("a refresh during a request polls again after it", async () => {
      let answer: (r: Response) => void = () => {};
      const s = clocked([
        () => json(full),
        () => new Promise<Response>((r) => (answer = r)),
        () => json(full),
      ]);
      s.poller.start();
      await s.settle();
      s.poller.refresh();
      await s.advance(0.4); // the second request is under way
      expect(s.urls).toHaveLength(2);
      s.poller.refresh();
      answer(json(full));
      await s.settle();
      await s.settle();
      await s.advance(0.4);
      expect(s.urls).toHaveLength(3);
    });

    test("does not undercut a backoff or Retry-After", async () => {
      const s = clocked([
        () => json(budget, 503),
        () => json(full, 200, { "Retry-After": "20" }),
        () => json(full),
      ]);
      s.poller.start();
      await s.settle();
      const retryS = budget.error.retry_after_s;
      s.poller.refresh();
      await s.advance(retryS - 0.1);
      expect(s.urls).toHaveLength(1);
      await s.advance(0.1);
      expect(s.urls).toHaveLength(2);
      s.poller.refresh();
      await s.advance(19.9);
      expect(s.urls).toHaveLength(2);
      await s.advance(0.1);
      expect(s.urls).toHaveLength(3);
    });

    test("does nothing while stopped", async () => {
      const s = clocked([]);
      s.poller.refresh();
      await s.advance(60);
      expect(s.urls).toEqual([]);
    });
  });

  describe("paused while the tab is hidden (F-25)", () => {
    test("no request starts while hidden, then exactly one at once when shown", async () => {
      const s = clocked([() => json(full), () => json(full), () => json(full)]);
      s.poller.start();
      await s.settle();
      expect(s.urls).toHaveLength(1);
      s.poller.hide();
      expect(s.timers()).toBe(0);
      await s.advance(10 * full.next_poll_s);
      expect(s.urls).toHaveLength(1);
      s.poller.show();
      await s.advance(0);
      expect(s.urls).toHaveLength(2);
      await s.advance(full.next_poll_s - 0.1);
      expect(s.urls).toHaveLength(2);
      await s.advance(0.1);
      expect(s.urls).toHaveLength(3);
    });

    test("a page that loads hidden makes no request until it is shown", async () => {
      const s = clocked([() => json(full)]);
      s.poller.hide();
      s.poller.start();
      await s.settle();
      await s.advance(120);
      expect(s.urls).toEqual([]);
      s.poller.show();
      await s.advance(0);
      expect(s.urls).toEqual(["/api/v1/live"]);
    });

    test("no request during a backoff, catch-up or pending refresh while hidden", async () => {
      const stale = { ...full, status: "stale" };
      const s = clocked([
        () => Promise.reject(new TypeError("offline")),
        () => json(stale),
        () => json(full),
      ]);
      s.poller.start();
      await s.settle(); // failed: backoff 2 s
      s.poller.hide();
      await s.advance(60);
      expect(s.urls).toHaveLength(1);
      s.poller.show();
      await s.advance(0);
      expect(s.urls).toHaveLength(2); // stale: catch-up in 2 s
      s.poller.hide();
      s.poller.refresh();
      s.poller.snapshot();
      await s.advance(60);
      expect(s.urls).toHaveLength(2);
      expect(s.timers()).toBe(0);
      s.poller.show();
      await s.advance(0);
      expect(s.urls).toEqual(["/api/v1/live", "/api/v1/live", "/api/v1/live"]);
    });

    test("shown during a backoff or Retry-After: one request as soon as it ends", async () => {
      const s = clocked([() => json(budget, 503), () => json(full)]);
      s.poller.start();
      await s.settle();
      const retryS = budget.error.retry_after_s;
      s.poller.hide();
      await s.advance(retryS / 2);
      s.poller.show();
      await s.advance(retryS / 2 - 0.1);
      expect(s.urls).toHaveLength(1);
      await s.advance(0.1);
      expect(s.urls).toHaveLength(2);
    });

    test("a request in flight when the tab hides schedules nothing after it", async () => {
      let answer: (r: Response) => void = () => {};
      const s = clocked([
        () => new Promise<Response>((r) => (answer = r)),
        () => json(full),
      ]);
      s.poller.start();
      await s.settle();
      s.poller.hide();
      answer(json(full));
      await s.settle();
      await s.settle();
      expect(s.timers()).toBe(0);
      await s.advance(10 * full.next_poll_s);
      expect(s.urls).toHaveLength(1);
      s.poller.show();
      await s.advance(0);
      expect(s.urls).toHaveLength(2);
    });

    test("rapid hide and show never overlap requests or add a second timer", async () => {
      const answers: ((r: Response) => void)[] = [];
      const hung = () => new Promise<Response>((done) => answers.push(done));
      const s = clocked([hung, () => json(full), () => json(full)]);
      s.poller.start();
      await s.settle();
      for (let i = 0; i < 5; i++) {
        s.poller.hide();
        s.poller.show();
      }
      await s.settle();
      expect(s.urls).toHaveLength(1); // the request in flight is the only one
      answers[0](json(full));
      await s.settle();
      await s.settle();
      expect(s.timers()).toBe(1); // one polling timer
      for (let i = 0; i < 5; i++) {
        s.poller.hide();
        s.poller.show();
      }
      await s.advance(0);
      expect(s.urls).toHaveLength(2); // shown again: one request at once
      expect(s.timers()).toBe(1);
      await s.advance(full.next_poll_s - 0.1);
      expect(s.urls).toHaveLength(2);
      await s.advance(0.1);
      expect(s.urls).toHaveLength(3);
    });

    test("a snapshot asked while hidden, with a request in flight, follows that request at once", async () => {
      let answer: (r: Response) => void = () => {};
      const s = clocked([
        () => json(full),
        () => new Promise<Response>((r) => (answer = r)),
        () => json(full),
      ]);
      s.poller.start();
      await s.settle();
      await s.advance(full.next_poll_s); // the delta request is under way
      s.poller.hide();
      s.poller.snapshot(); // B-4 resume, still hidden
      s.poller.show();
      answer(json(delta));
      await s.settle();
      await s.settle();
      await s.advance(0);
      expect(s.urls).toHaveLength(3);
      expect(s.urls[2]).toBe("/api/v1/live");
      expect(s.etags[2]).toBeNull();
    });

    test("a snapshot pending from before the hide follows the request in flight once shown", async () => {
      let answer: (r: Response) => void = () => {};
      const s = clocked([
        () => json(full),
        () => new Promise<Response>((r) => (answer = r)),
        () => json(full),
      ]);
      s.poller.start();
      await s.settle();
      await s.advance(full.next_poll_s);
      s.poller.snapshot();
      s.poller.hide();
      s.poller.show();
      answer(json(delta));
      await s.settle();
      await s.settle();
      await s.advance(0);
      expect(s.urls).toEqual([
        "/api/v1/live",
        `/api/v1/live?since=${full.epoch}`,
        "/api/v1/live",
      ]);
    });

    test("a snapshot after a request in flight still waits out a Retry-After", async () => {
      let answer: (r: Response) => void = () => {};
      const s = clocked([
        () => json(full),
        () => new Promise<Response>((r) => (answer = r)),
        () => json(full),
      ]);
      s.poller.start();
      await s.settle();
      await s.advance(full.next_poll_s);
      s.poller.hide();
      s.poller.snapshot();
      s.poller.show();
      answer(json(budget, 503));
      await s.settle();
      await s.settle();
      const retryS = budget.error.retry_after_s;
      await s.advance(retryS - 0.1);
      expect(s.urls).toHaveLength(2);
      await s.advance(0.1);
      expect(s.urls).toHaveLength(3);
      expect(s.urls[2]).toBe("/api/v1/live");
    });

    test("show while visible changes nothing", async () => {
      const s = clocked([() => json(full), () => json(full)]);
      s.poller.start();
      await s.settle();
      s.poller.show();
      await s.advance(full.next_poll_s - 0.1);
      expect(s.urls).toHaveLength(1);
      await s.advance(0.1);
      expect(s.urls).toHaveLength(2);
    });
  });

  describe("staying alive (B-6)", () => {
    /** The kinds of the events so far, and a handler that records them. */
    function recorder(fail: (e: PollEvent) => boolean = () => false) {
      const events: PollEvent[] = [];
      const onEvent = (e: PollEvent) => {
        events.push(e);
        if (fail(e)) throw new Error("apply failed");
      };
      return { events, onEvent, kinds: () => events.map((e) => e.kind) };
    }

    test("a response that cannot be applied is reported, and the next poll asks for a full snapshot", async () => {
      let thrown = 0;
      const r = recorder((e) => e.kind === "data" && thrown++ === 0);
      const s = clocked(
        [() => json(full, 200, { ETag: '"a"' }), () => json(full)],
        r.onEvent,
        1,
      );
      s.poller.start();
      await s.settle();
      expect(r.events[1]).toMatchObject({
        kind: "failure",
        result: { kind: "error", status: 0, message: "apply failed" },
        retryInS: 2,
      });
      await s.advance(1.9);
      expect(s.urls).toHaveLength(1);
      await s.advance(0.1);
      // No `since`: the response that failed was not applied, or only in part.
      expect(s.urls).toEqual(["/api/v1/live", "/api/v1/live"]);
      expect(r.kinds()).toEqual(["data", "failure", "data"]);
    });

    test("keeps polling, with backoff, while every event throws", async () => {
      const r = recorder(() => true);
      const s = clocked(
        [() => json(full), () => json(full), () => json(full)],
        r.onEvent,
        1,
      );
      s.poller.start();
      await s.settle();
      await s.advance(2);
      expect(s.urls).toHaveLength(2);
      await s.advance(3.9);
      expect(s.urls).toHaveLength(2);
      await s.advance(0.1);
      expect(s.urls).toHaveLength(3);
    });

    test("a request without an answer is aborted after 15 s and tried again", async () => {
      const r = recorder();
      let signal: AbortSignal | undefined;
      let answer: (r: Response) => void = () => {};
      const s = clocked(
        [
          (sig) => {
            signal = sig;
            return new Promise<Response>((done) => (answer = done));
          },
          () => json(full),
        ],
        r.onEvent,
        1,
      );
      s.poller.start();
      await s.settle();
      await s.advance(14.9);
      expect(r.events).toEqual([]);
      expect(signal?.aborted).toBe(false);
      await s.advance(0.1);
      expect(signal?.aborted).toBe(true);
      expect(r.events).toEqual([
        {
          kind: "failure",
          result: { kind: "network", message: "no answer after 15 s" },
          retryInS: 2,
        },
      ]);
      await s.advance(2);
      expect(s.urls).toHaveLength(2);
      // An answer that comes after all is not applied.
      answer(json(full));
      await s.settle();
      expect(r.kinds()).toEqual(["failure", "data"]);
    });

    test("an answered request leaves no timeout behind", async () => {
      const r = recorder();
      const s = clocked([() => json(full), () => json(full)], r.onEvent);
      s.poller.start();
      await s.settle();
      await s.advance(full.next_poll_s - 0.1);
      expect(r.kinds()).toEqual(["data"]);
    });

    test("stop and start during a request: one poll per interval afterwards", async () => {
      const answers: ((r: Response) => void)[] = [];
      const hung = () => new Promise<Response>((done) => answers.push(done));
      const s = clocked([hung, () => json(full), () => json(full)]);
      s.poller.start();
      await s.settle();
      s.poller.stop();
      s.poller.start();
      await s.settle();
      // The request under way serves the new start: no second one beside it.
      expect(s.urls).toHaveLength(1);
      for (const done of answers) done(json(full));
      await s.settle();
      await s.advance(full.next_poll_s - 0.1);
      expect(s.urls).toHaveLength(1);
      await s.advance(0.1);
      expect(s.urls).toHaveLength(2);
      await s.advance(full.next_poll_s - 0.1);
      expect(s.urls).toHaveLength(2);
    });
  });
});
