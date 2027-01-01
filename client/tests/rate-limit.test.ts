// How the page behaves when the server answers 429: it never asks before
// `Retry-After`, backs off with jitter up to a cap, and says what is going on.
import { beforeAll, describe, expect, test } from "vitest";
import { ApiClient, MAX_RETRY_AFTER_S } from "../src/api/client.ts";
import type { LiveResponse } from "../src/api/types.ts";
import {
  DEFAULT_POLLER_TIMING,
  retryWaitS,
  type Timer,
} from "../src/data/live/poller.ts";
import { LOOKUP_TRIES } from "../src/data/live/lookups.ts";
import { LiveSource } from "../src/data/live/source.ts";
import { loadingText } from "../src/features/live-loading/loading.ts";
import { RouteSelection } from "../src/features/route-line/selection.ts";
import { feedBadge } from "../src/features/playback/feed.ts";
import fullJson from "../../contracts/fixtures/v1/live-full.json";
import aircraft from "../../contracts/fixtures/v1/aircraft.json";
import traceJson from "../../contracts/fixtures/v1/trace.json";

const full = fullJson as LiveResponse;
const START_S = full.server_time;

const json = (
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
) => new Response(JSON.stringify(body), { status, headers });

const limited = (retryAfterS: number) =>
  json(
    {
      error: {
        code: "rate_limited",
        message: "too many requests from this network",
        retry_after_s: retryAfterS,
      },
    },
    429,
    { "Retry-After": String(retryAfterS) },
  );

const settle = () => new Promise((r) => setTimeout(r, 0));

/** A live source on a fake server and clock. `live` and `lookup` answer. */
function page(
  answer: {
    live?: () => Response | Promise<Response>;
    lookup?: (
      path: string,
      signal?: AbortSignal | null,
    ) => Response | Promise<Response>;
  },
  random = () => 0,
) {
  let nowS = START_S;
  let next = 0;
  const pending = new Map<number, { at: number; fn: () => void }>();
  const timer: Timer = {
    set: (fn, ms) => {
      pending.set(++next, { at: nowS + ms / 1000, fn });
      return next;
    },
    clear: (h) => void pending.delete(h as number),
  };
  /** When each request started, seconds since the start. */
  const live: number[] = [];
  const lookups: { path: string; at: number }[] = [];
  const source = new LiveSource({
    label: "test",
    client: new ApiClient("/api/v1", async (url, init) => {
      const at = nowS - START_S;
      const path = url.replace("/api/v1/", "");
      if (path.startsWith("live")) {
        live.push(at);
        return answer.live?.() ?? json({ ...full, server_time: nowS });
      }
      lookups.push({ path, at });
      return answer.lookup?.(path, init?.signal) ?? json(aircraft);
    }),
    poller: { random },
    timer,
    now: () => nowS,
  });
  async function advance(s: number) {
    // Requests already started get their answer, and set their timers, first.
    await settle();
    const end = nowS + s;
    for (;;) {
      const due = [...pending].filter(([, t]) => t.at <= end);
      if (!due.length) break;
      const [h, t] = due.reduce((a, b) => (b[1].at < a[1].at ? b : a));
      pending.delete(h);
      nowS = Math.max(nowS, t.at);
      t.fn();
      await settle();
    }
    nowS = end;
    await settle();
  }
  return { source, live, lookups, advance, timers: () => pending.size };
}

describe("retryWaitS", () => {
  const wait = (failures: number, retryAfterS: number | undefined, r: number) =>
    retryWaitS(failures, retryAfterS, {
      ...DEFAULT_POLLER_TIMING,
      random: () => r,
    });

  test("doubles, with jitter over the upper half, up to the cap", () => {
    expect([1, 2, 3, 4, 5, 6, 50].map((n) => wait(n, undefined, 1))).toEqual([
      2, 4, 8, 16, 32, 60, 60,
    ]);
    expect([1, 2, 3, 50].map((n) => wait(n, undefined, 0))).toEqual([
      1, 2, 4, 30,
    ]);
  });

  test("is never below Retry-After, and spreads pages that share one", () => {
    expect(wait(1, 20, 0)).toBe(20);
    expect(wait(1, 20, 1)).toBe(21);
    expect(wait(4, 20, 1)).toBe(28);
    for (let n = 1; n < 12; n++)
      for (const r of [0, 0.3, 1])
        for (const after of [1, 7, 90])
          expect(wait(n, after, r)).toBeGreaterThanOrEqual(after);
  });
});

describe("polling under a rate limit", () => {
  test("waits Retry-After, backs off further on each 429, and resets after a success", async () => {
    const answers = [limited(3), limited(3), limited(3)];
    const p = page({ live: () => answers.shift()! });
    const stop = p.source.subscribe(() => {});
    await p.advance(20);
    // Waits: max(1, 3), max(2, 3), max(4, 3).
    expect(p.live).toEqual([0, 3, 6, 10]);
    answers.push(limited(1));
    await p.advance(full.next_poll_s);
    // A scheduled poll, limited again: back to the first, shortest wait.
    expect(p.live.slice(4, 6)).toEqual([40, 41]);
    stop();
  });

  test("camera moves and resubscribing do not ask before Retry-After ends", async () => {
    const answers = [limited(10)];
    const p = page({ live: () => answers.shift()! });
    const stop = p.source.subscribe(() => {});
    await settle();
    for (let i = 0; i < 8; i++) {
      p.source.focus({ bbox: [i, 40, i + 3, 43], sel: null });
      await p.advance(1);
    }
    stop();
    const again = p.source.subscribe(() => {});
    await p.advance(1.9);
    expect(p.live).toEqual([0]);
    await p.advance(0.1);
    expect(p.live).toEqual([0, 10]);
    again();
  });

  test("resubscribing while a retry is under way does not start a second loop", async () => {
    let answer!: (r: Response) => void;
    const answers: (Response | Promise<Response>)[] = [
      limited(1),
      new Promise<Response>((done) => (answer = done)),
    ];
    const p = page({ live: () => answers.shift()! });
    const stop = p.source.subscribe(() => {});
    await p.advance(1);
    expect(p.live).toEqual([0, 1]);
    stop();
    await p.advance(1);
    const again = p.source.subscribe(() => {});
    await p.advance(1);
    expect(p.live).toEqual([0, 1]);
    // Its answer schedules the next poll, and only one.
    answer(json(full));
    await p.advance(full.next_poll_s);
    expect(p.live).toEqual([0, 1, 3 + full.next_poll_s]);
    again();
  });

  test("a hidden page does not retry; once shown it still waits out Retry-After", async () => {
    const answers = [limited(10)];
    const p = page({ live: () => answers.shift()! });
    const stop = p.source.subscribe(() => {});
    await settle();
    p.source.pause();
    await p.advance(4);
    p.source.resume();
    await p.advance(5.9);
    expect(p.live).toEqual([0]);
    await p.advance(0.1);
    expect(p.live).toEqual([0, 10]);
    p.source.pause();
    await p.advance(600);
    expect(p.live).toHaveLength(2);
    stop();
  });

  test("the feed says it slowed down, not that it is offline or full", async () => {
    const answers = [json(full), limited(7)];
    const p = page({ live: () => answers.shift()! });
    const stop = p.source.subscribe(() => {});
    await p.advance(full.next_poll_s);
    const feed = p.source.feed();
    expect(feed.status).toBe("limited");
    expect(feedBadge(feed)).toEqual({
      kind: "limited",
      text: "Retrying",
      help: "Too many requests from your network. Retry in 7 s.",
    });
    expect(loadingText(feed)).toEqual({
      state: "limited",
      title: "Too many requests",
      detail: "Too many requests from your network. Retry in 7 s.",
    });
    await p.advance(7);
    expect(p.source.feed().status).toBe("ok");
    stop();
  });

  test("an absurd Retry-After cannot overflow the timer into an immediate retry", async () => {
    const client = new ApiClient("/api/v1", async () => limited(1e10));
    expect(await client.live()).toMatchObject({
      code: "rate_limited",
      retryAfterS: MAX_RETRY_AFTER_S,
    });
    // setTimeout runs at once above 2^31 - 1 ms.
    expect((MAX_RETRY_AFTER_S + 60) * 1000).toBeLessThan(2 ** 31);
  });
});

describe("aircraft lookups under a rate limit", () => {
  test("a limited lookup is asked again after Retry-After and then answered", async () => {
    const answers = [limited(5)];
    const p = page({ lookup: () => answers.shift() ?? json(aircraft) });
    const result = p.source.details("3c6444");
    await p.advance(4.9);
    expect(p.lookups).toHaveLength(1);
    await p.advance(0.1);
    expect((await result).kind).toBe("found");
    expect(p.lookups.map((l) => l.at)).toEqual([0, 5]);
  });

  test("gives up after a few tries and says when to try again", async () => {
    const p = page({ lookup: () => limited(2) });
    const result = p.source.trace("3c6444");
    await p.advance(600);
    expect(await result).toMatchObject({
      kind: "unavailable",
      reason: "error",
      retryAfterS: expect.any(Number),
    });
    expect(p.lookups).toHaveLength(LOOKUP_TRIES);
    expect(p.timers()).toBe(0);
  });

  test("clicking through aircraft while limited sends one request for the last", async () => {
    const answers = [limited(5)];
    const p = page({ lookup: () => answers.shift() ?? json(aircraft) });
    const ids = ["000001", "000002", "000003", "000004", "3c6444"];
    const results = [];
    for (const id of ids) {
      results.push(p.source.details(id));
      await p.advance(0.5);
    }
    await p.advance(60);
    expect(p.lookups.map((l) => l.path)).toEqual([
      "aircraft/000001",
      "aircraft/3c6444",
    ]);
    expect((await Promise.all(results)).map((r) => r.kind)).toEqual([
      "unavailable",
      "unavailable",
      "unavailable",
      "unavailable",
      "found",
    ]);
  });

  test("the newest lookup wins when both are refused out of order, and none outlives the source", async () => {
    const answers: ((r: Response) => void)[] = [];
    const p = page({
      lookup: () => new Promise<Response>((done) => answers.push(done)),
    });
    const stop = p.source.subscribe(() => {});
    const old = p.source.details("000001");
    const newest = p.source.details("3c6444");
    answers[0](limited(5));
    await settle();
    answers[1](limited(5));
    expect((await old).kind).toBe("unavailable");
    await p.advance(10);
    expect(p.lookups.slice(2).map((l) => l.path)).toEqual(["aircraft/3c6444"]);
    // The source closes while that retry is under way: it is the last one.
    stop();
    answers[2](limited(5));
    expect((await newest).kind).toBe("unavailable");
    await p.advance(600);
    expect(p.lookups).toHaveLength(3);
  });

  test("a hidden page does not retry a lookup until it is shown", async () => {
    const answers = [limited(5)];
    const p = page({ lookup: () => answers.shift() ?? json(aircraft) });
    const result = p.source.details("3c6444");
    await p.advance(1);
    p.source.pause();
    await p.advance(600);
    expect(p.lookups).toHaveLength(1);
    p.source.resume();
    await p.advance(0);
    expect((await result).kind).toBe("found");
    expect(p.lookups).toHaveLength(2);
  });

  test("does not keep the user waiting through a long Retry-After", async () => {
    const p = page({ lookup: () => limited(3600) });
    expect(await p.source.trace("3c6444")).toMatchObject({
      kind: "unavailable",
      retryAfterS: 3600,
    });
    // Nor does another lookup ask the server again meanwhile.
    expect(await p.source.trace("4ca1b2")).toMatchObject({
      kind: "unavailable",
    });
    expect(p.lookups).toHaveLength(1);
  });

  /** A server that accepts the request and then sends nothing. */
  const noAnswer = () => new Promise<Response>(() => {});
  /** A server that sends the headers, and then never the end of the body. */
  const noBody = () => new Response(new ReadableStream());

  test.each([
    { kind: "details", stall: "answer", hang: noAnswer },
    { kind: "details", stall: "body", hang: noBody },
    { kind: "trace", stall: "answer", hang: noAnswer },
    { kind: "trace", stall: "body", hang: noBody },
  ] as const)(
    "$kind: a retry whose $stall never comes is aborted after 35 s, and the lookup fails",
    async ({ kind, hang }) => {
      const signals: (AbortSignal | null | undefined)[] = [];
      const p = page({
        lookup: (_, signal) => {
          signals.push(signal);
          return signals.length === 1 ? limited(2) : hang();
        },
      });
      let result: unknown;
      void p.source[kind]("3c6444").then((r) => (result = r));
      // The server itself waits up to 30 s for ADSB.lol: no less than that.
      await p.advance(2 + 34.9);
      expect(p.lookups.map((l) => l.at)).toEqual([0, 2]);
      expect(result).toBeUndefined();
      expect(signals[1]?.aborted).toBe(false);
      await p.advance(0.1);
      expect(signals[1]?.aborted).toBe(true);
      expect(result).toMatchObject({
        kind: "unavailable",
        message: "Network error: no answer after 35 s",
      });
      // Not asked again: the request may have reached ADSB.lol.
      await p.advance(600);
      expect(p.lookups).toHaveLength(2);
      expect(p.timers()).toBe(0);
    },
  );

  test("a first request without an answer ends too, also while hidden, and the next one asks again", async () => {
    const answers = [noAnswer()];
    const p = page({ lookup: () => answers.shift() ?? json(aircraft) });
    let result: unknown;
    void p.source.details("3c6444").then((r) => (result = r));
    await p.advance(1);
    p.source.pause();
    await p.advance(34);
    expect(result).toMatchObject({ kind: "unavailable" });
    p.source.resume();
    expect((await p.source.details("3c6444")).kind).toBe("found");
    // An answered request leaves no timeout behind.
    expect(p.timers()).toBe(0);
  });

  test("other failures are not retried: a retry would cost upstream budget", async () => {
    const p = page({
      lookup: () =>
        json(
          {
            error: {
              code: "upstream_unavailable",
              message: "down",
              retry_after_s: 1,
            },
          },
          503,
        ),
    });
    expect(await p.source.trace("3c6444")).toMatchObject({
      kind: "unavailable",
      reason: "upstream",
    });
    await p.advance(60);
    expect(p.lookups).toHaveLength(1);
  });
});

describe("the wait that aircraft lookups share", () => {
  /** Details are refused for `detailsS`, history for `traceS`; then both answer. */
  function refuseBoth(traceS: number, detailsS: number) {
    const first = new Set<string>();
    return page(
      {
        lookup: (path) => {
          const isTrace = path.endsWith("/trace");
          if (!first.has(path)) {
            first.add(path);
            return limited(isTrace ? traceS : detailsS);
          }
          return json(isTrace ? traceJson : aircraft);
        },
      },
      () => 0.5,
    );
  }

  test.each([
    // The second refusal in a row waits max(2, Retry-After) + 2 × 0.5.
    { name: "a longer one", detailsS: 10, untilS: 11 },
    { name: "an equal one", detailsS: 1, untilS: 3 },
  ])(
    "$name that comes later also holds back a lookup that waits already",
    async ({ detailsS, untilS }) => {
      const p = refuseBoth(1, detailsS);
      // Both under way at once; the first refusal alone would wait 1.5 s.
      const trace = p.source.trace("3c6444");
      const details = p.source.details("3c6444");
      await p.advance(untilS - 0.1);
      expect(p.lookups).toHaveLength(2);
      await p.advance(0.1);
      expect((await trace).kind).toBe("found");
      expect((await details).kind).toBe("found");
      for (const { at } of p.lookups.slice(2)) expect(at).toBe(untilS);
      expect(p.lookups).toHaveLength(4);
    },
  );

  test("a lookup gives up if the wait became too long for it", async () => {
    const answers: ((r: Response) => void)[] = [];
    const p = page({
      lookup: () => new Promise<Response>((done) => answers.push(done)),
    });
    const trace = p.source.trace("3c6444");
    const details = p.source.details("3c6444");
    answers[0](limited(1));
    await settle();
    answers[1](limited(3600));
    await p.advance(2);
    expect(await trace).toMatchObject({
      kind: "unavailable",
      retryAfterS: 3599,
    });
    expect((await details).kind).toBe("unavailable");
    expect(p.lookups).toHaveLength(2);
    expect(p.timers()).toBe(0);
  });
});

describe("retries for an aircraft that is no longer selected", () => {
  let Explorer: typeof import("../src/state/explorer.svelte.ts").Explorer;
  beforeAll(async () => {
    // The Explorer reads media queries when it is made.
    globalThis.matchMedia ??= (() => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    })) as unknown as typeof matchMedia;
    ({ Explorer } = await import("../src/state/explorer.svelte.ts"));
  });

  const ID = "3c6444";

  /** A page whose first request of `refused` gets a 429 for 5 s. */
  function refuseOnce(refused: "details" | "trace") {
    let left = 1;
    return page({
      lookup: (path) => {
        const isTrace = path.endsWith("/trace");
        if (isTrace === (refused === "trace") && left-- > 0) return limited(5);
        return json(isTrace ? traceJson : aircraft);
      },
    });
  }

  function routes(source: LiveSource) {
    return new RouteSelection(
      {
        details: (id, wanted) => source.details(id, wanted),
        trace: (id, wanted) => source.trace(id, wanted),
      },
      () => {},
    );
  }

  test.each(["details", "trace"] as const)(
    "%s: none after the selection is cleared",
    async (kind) => {
      const p = refuseOnce(kind);
      const selection = routes(p.source);
      selection.select(ID);
      await p.advance(1);
      const before = p.lookups.length;
      selection.select(undefined);
      await p.advance(60);
      expect(p.lookups).toHaveLength(before);
      expect(p.timers()).toBe(0);
      // Selected again later, the aircraft is asked for again.
      selection.select(ID);
      await p.advance(0);
      expect(selection.state?.trace?.kind).toBe("found");
    },
  );

  test.each(["details", "trace"] as const)(
    "%s: one if it is selected again before the wait ends",
    async (kind) => {
      const p = refuseOnce(kind);
      const selection = routes(p.source);
      selection.select(ID);
      await p.advance(1);
      selection.select(undefined);
      await p.advance(1);
      selection.select(ID);
      await p.advance(60);
      expect(selection.state?.trace?.kind).toBe("found");
      // Details, history, and one retry.
      expect(p.lookups).toHaveLength(3);
    },
  );

  test("details: the card's wait ends only when the card lets go too", async () => {
    for (const cardOpen of [true, false]) {
      const p = refuseOnce("details");
      const selection = routes(p.source);
      const card = p.source.details(ID, () => cardOpen);
      selection.select(ID);
      await p.advance(1);
      selection.select(undefined);
      await p.advance(60);
      expect((await card).kind).toBe(cardOpen ? "found" : "unavailable");
      expect(p.lookups).toHaveLength(cardOpen ? 2 : 1);
    }
  });

  /** The app with `ID` selected and its history refused for 5 s. */
  async function appWithRefusedTrace() {
    const p = refuseOnce("trace");
    const app = new Explorer(p.source);
    const stop = app.connect();
    await p.advance(0);
    app.select(app.flights.find((f) => f.icao24 === ID)!);
    void app.loadDetails(ID);
    await p.advance(1);
    const traces = () => p.lookups.filter((l) => l.path.endsWith("/trace"));
    expect(traces()).toHaveLength(1);
    return { p, app, stop, traces };
  }

  test("the app: closing the selection ends the retry", async () => {
    const { p, app, stop, traces } = await appWithRefusedTrace();
    app.deselect();
    await p.advance(20);
    expect(traces()).toHaveLength(1);
    stop();
  });

  test("the app: flight mode keeps the retry it took over, until it ends", async () => {
    for (const leave of [false, true]) {
      const { p, app, stop, traces } = await appWithRefusedTrace();
      app.track(ID);
      app.deselect();
      if (leave) app.untrack();
      await p.advance(20);
      expect(traces()).toHaveLength(leave ? 1 : 2);
      if (!leave) expect(app.trace?.result?.kind).toBe("found");
      app.untrack();
      stop();
    }
  });

  test("the app: a retry that flight mode asked for ends with it", async () => {
    const p = refuseOnce("trace");
    const app = new Explorer(p.source);
    const stop = app.connect();
    await p.advance(0);
    app.track(ID);
    await p.advance(1);
    app.untrack();
    await p.advance(20);
    expect(p.lookups.map((l) => l.path)).toEqual([`aircraft/${ID}/trace`]);
    stop();
  });
});
