// The server's cap on concurrent active sessions, as the page sees it: the
// slot is given back when the page is hidden or left, asked for again when it
// is shown, and a full server gets few, spread-out retries.
import { describe, expect, test } from "vitest";
import { ApiClient } from "../src/api/client.ts";
import type { LiveResponse } from "../src/api/types.ts";
import type { FeedState } from "../src/domain/source.ts";
import { LiveSource } from "../src/data/live/source.ts";
import { followVisibility } from "../src/data/live/visibility.ts";
import { loadingText } from "../src/features/live-loading/loading.ts";
import { feedBadge } from "../src/features/playback/feed.ts";
import fullJson from "../../contracts/fixtures/v1/live-full.json";

const full = fullJson as LiveResponse;
const RETRY_AFTER_S = 15;
const settle = () => new Promise((r) => setTimeout(r, 0));

/** A live source on a fake clock, and a server that can be full. */
function harness(random = () => 0) {
  let nowS = full.server_time;
  let next = 0;
  const pending = new Map<number, { at: number; fn: () => void }>();
  const server: { full: boolean; wait?: Promise<void> } = { full: false };
  /** The ids the server has seen a release for: it serves them no more. */
  const released = new Set<string | null>();
  const calls: {
    method: string;
    url: string;
    id: string | null;
    keepalive?: boolean;
    atS: number;
  }[] = [];
  const client = new ApiClient("/api/v1", async (url, init) => {
    const id = new Headers(init?.headers).get("X-Viewer-Id");
    calls.push({
      method: init?.method ?? "GET",
      url,
      id,
      keepalive: init?.keepalive,
      atS: nowS,
    });
    if (init?.method === "DELETE") {
      released.add(id);
      return new Response(null, { status: 204 });
    }
    // The request reaches the server only now, maybe after a release.
    await server.wait;
    if (released.has(id))
      return new Response(
        JSON.stringify({
          error: { code: "session_released", message: "The session is over." },
        }),
        { status: 409 },
      );
    if (url.endsWith("/trace"))
      return new Response(
        JSON.stringify({ error: { code: "not_found", message: "No trace." } }),
        { status: 404 },
      );
    if (server.full)
      return new Response(
        JSON.stringify({
          error: {
            code: "at_capacity",
            message:
              "Sky Karen is at capacity right now. Please try again shortly.",
            retry_after_s: RETRY_AFTER_S,
          },
        }),
        { status: 503, headers: { "Retry-After": String(RETRY_AFTER_S) } },
      );
    return new Response(JSON.stringify({ ...full, server_time: nowS }));
  });
  const source = new LiveSource({
    label: "test",
    client,
    now: () => nowS,
    poller: { random },
    timer: {
      set: (fn, ms) => {
        pending.set(++next, { at: nowS + ms / 1000, fn });
        return next;
      },
      clear: (h) => void pending.delete(h as number),
    },
  });
  return {
    source,
    client,
    server,
    calls,
    polls: () => calls.filter((c) => c.url.includes("/live")),
    releases: () => calls.filter((c) => c.method === "DELETE"),
    async advance(s: number) {
      const end = nowS + s;
      for (;;) {
        const due = [...pending]
          .filter(([, t]) => t.at <= end)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        pending.delete(due[0]);
        nowS = due[1].at;
        due[1].fn();
        await settle();
      }
      nowS = end;
    },
  };
}

/** A document and window whose events the test fires. */
function fakePage() {
  const doc = Object.assign(new EventTarget(), {
    visibilityState: "visible" as DocumentVisibilityState,
  });
  const win = new EventTarget();
  return {
    doc,
    win,
    set(state: DocumentVisibilityState) {
      doc.visibilityState = state;
      doc.dispatchEvent(new Event("visibilitychange"));
    },
  };
}

/** A page that has polled once. */
async function opened(random?: () => number) {
  const h = harness(random);
  const page = fakePage();
  followVisibility(page.doc, h.source, page.win);
  const statuses: FeedState["status"][] = [];
  const close = h.source.subscribe(() => {
    statuses.push(h.source.feed().status);
  });
  await settle();
  return { ...h, page, close, statuses };
}

describe("the slot is held only while the page is in the foreground", () => {
  test("hiding the page releases its session, with a request that outlives the page", async () => {
    const h = await opened();
    const id = h.polls()[0].id;
    h.page.set("hidden");
    expect(h.releases()).toMatchObject([
      { url: "/api/v1/session", id, keepalive: true },
    ]);
  });

  test("showing it again asks for a new slot, which a late release cannot take", async () => {
    const h = await opened();
    h.page.set("hidden");
    h.page.set("visible");
    await h.advance(0);
    const [before, after] = h.polls();
    expect(after.id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(after.id).not.toBe(before.id);
  });

  test("leaving the page releases once, however many signals arrive", async () => {
    const h = await opened();
    h.page.win.dispatchEvent(new Event("pagehide"));
    h.page.set("hidden");
    h.page.win.dispatchEvent(new Event("pagehide"));
    h.close();
    expect(h.releases()).toHaveLength(1);
  });

  test("a page back from the back/forward cache asks again", async () => {
    const h = await opened();
    h.page.win.dispatchEvent(new Event("pagehide"));
    h.page.win.dispatchEvent(new Event("pageshow"));
    await h.advance(0);
    expect(h.polls()).toHaveLength(2);
  });

  test("a page that never asked has nothing to release", async () => {
    const h = harness();
    h.source.pause();
    expect(h.calls).toEqual([]);
  });

  test("a hidden page asks for no details or history until it is shown", async () => {
    const h = await opened();
    h.page.set("hidden");
    // The refresh timer of an open history fires in the background too.
    const history = h.source.trace("3c6444");
    const details = h.source.details("3c6444");
    await h.advance(600);
    expect(h.calls.at(-1)?.method).toBe("DELETE");
    expect(h.releases()).toHaveLength(1);

    h.page.set("visible");
    h.page.set("hidden");
    await h.advance(600);
    expect(h.calls.at(-1)?.method).toBe("DELETE");

    h.page.set("visible");
    await h.advance(0);
    await Promise.all([history, details]);
    const last = h.calls.slice(-3);
    expect(last.map((c) => c.url.split("?")[0]).sort()).toEqual([
      "/api/v1/aircraft/3c6444",
      "/api/v1/aircraft/3c6444/trace",
      "/api/v1/live",
    ]);
    expect(new Set(last.map((c) => c.id)).size).toBe(1);
  });

  test("hiding and showing during a poll asks for the new slot as soon as it ends", async () => {
    const h = await opened();
    let answer = () => {};
    h.server.wait = new Promise((done) => (answer = done));
    await h.advance(full.next_poll_s); // the second poll is under way
    h.page.set("hidden");
    h.page.set("visible");
    h.server.wait = undefined;
    answer();
    await settle();
    await h.advance(0);
    const ids = h.polls().map((c) => c.id);
    expect(ids).toHaveLength(3);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
    // The refused request was the old session's: nothing failed for this one.
    expect(h.statuses).not.toContain("error");
    // Once only: then the normal schedule again (here a catch-up after 2 s).
    await h.advance(1);
    expect(h.polls()).toHaveLength(3);
  });

  test("history asked before a hide that overtakes it is asked again when shown", async () => {
    const h = await opened();
    const traces = () => h.calls.filter((c) => c.url.endsWith("/trace"));
    let arrive = () => {};
    h.server.wait = new Promise((done) => (arrive = done));
    const history = h.source.trace("3c6444");
    h.page.set("hidden");
    h.server.wait = undefined;
    arrive();
    await h.advance(600);
    expect(traces()).toHaveLength(1); // not again while hidden

    h.page.set("visible");
    expect(await history).toEqual({ kind: "none" });
    const [before, after] = traces();
    expect(after.id).not.toBe(before.id);
    expect(traces()).toHaveLength(2);
  });

  test("the details and history requests name the same session", async () => {
    const h = await opened();
    await h.client.aircraft("3c6444");
    await h.client.trace("3c6444");
    expect(new Set(h.calls.map((c) => c.id)).size).toBe(1);
  });
});

describe("a full server", () => {
  test("the page says so, and recovers when a slot is free", async () => {
    const h = harness();
    h.server.full = true;
    h.source.subscribe(() => {});
    await settle();
    const feed = h.source.feed();
    expect(feed.status).toBe("capacity");
    const text = loadingText(feed);
    expect(`${text.title} ${text.detail}`).toMatch(
      /^Sky Karen is at capacity right now\. Please try again shortly\. .*15 s/,
    );
    expect(feedBadge(feed)?.text).toBe("At capacity");
    h.server.full = false;
    await h.advance(RETRY_AFTER_S);
    expect(h.source.feed().status).toBe("ok");
  });

  test("it is not shown as a rate limit or a failure", () => {
    const failed: FeedState = { status: "error", attribution: [] };
    expect(loadingText(failed).title).not.toMatch(/capacity/);
    expect(feedBadge(failed)?.text).toBe("Offline");
  });

  test("retries wait at least Retry-After and at most 90 s, and slow down", async () => {
    for (const random of [() => 0, () => 0.999]) {
      const h = harness(random);
      h.server.full = true;
      h.source.subscribe(() => {});
      await settle();
      await h.advance(3600);
      const at = h.polls().map((c) => c.atS);
      const waits = at.slice(1).map((t, i) => t - at[i]);
      expect(Math.min(...waits)).toBeGreaterThanOrEqual(RETRY_AFTER_S);
      expect(Math.max(...waits)).toBeLessThanOrEqual(90);
      expect(waits.at(-1)).toBeGreaterThanOrEqual(60);
      // One hour of a full server: no storm.
      expect(at.length).toBeLessThan(65);
    }
  });

  test("jitter spreads pages that were rejected together", async () => {
    const second = async (random: () => number) => {
      const h = harness(random);
      h.server.full = true;
      h.source.subscribe(() => {});
      await settle();
      await h.advance(60);
      return h.polls()[1].atS - h.polls()[0].atS;
    };
    expect(await second(() => 0)).toBeCloseTo(15);
    expect(await second(() => 0.8)).toBeCloseTo(21);
  });

  test("moving the map or switching tabs does not retry early", async () => {
    const h = await opened();
    h.page.set("hidden");
    h.server.full = true;
    h.page.set("visible");
    await h.advance(0);
    const before = h.polls().length;
    for (let i = 0; i < 5; i++) {
      h.source.focus({ bbox: [i, 40, i + 1, 41], sel: null });
      h.page.set("hidden");
      h.page.set("visible");
      await h.advance(1);
    }
    expect(h.polls()).toHaveLength(before);
  });
});
