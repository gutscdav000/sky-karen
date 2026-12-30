// B-4: the page resumes after the device slept or the browser stopped the
// tab. The wall clock has jumped 5 minutes and no poll ran in between.
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { ApiClient } from "../src/api/client.ts";
import type { LiveResponse } from "../src/api/types.ts";
import { LiveSource } from "../src/data/live/source.ts";
import { followVisibility } from "../src/data/live/visibility.ts";
import fullJson from "../../contracts/fixtures/v1/live-full.json";
import aircraftJson from "../../contracts/fixtures/v1/aircraft.json";
import traceJson from "../../contracts/fixtures/v1/trace.json";

const full = fullJson as LiveResponse;
const IDS = ["3c6444", "4ca1b2", "a1b2c3"];
const SLEEP_S = 300;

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
afterEach(() => vi.restoreAllMocks());

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200 });
const settle = () => new Promise((r) => setTimeout(r, 0));

/**
 * A live source on a fake clock, timer and server. The server answers as the
 * contract says: a full snapshot with metadata to a request without `since`,
 * and to a request with `since` a delta, without the metadata it sent before.
 */
function harness() {
  let nowS = full.server_time;
  const pending = new Map<number, { at: number; fn: () => void }>();
  let next = 0;
  /** The `/live` request URLs. */
  const requests: string[] = [];
  const net = { offline: false };
  const answer = (url: string): LiveResponse => {
    if (requests.length === 1) return full;
    const delta = url.includes("since=");
    return {
      ...full,
      // 8 epochs later: inside the 12 epochs the server answers with a delta.
      epoch: full.epoch + 8,
      full: !delta,
      server_time: nowS,
      upd: { ...full.upd, t: full.upd.t.map(() => Math.floor(nowS) - 8) },
      meta: delta ? {} : full.meta,
    };
  };
  const source = new LiveSource({
    label: "test",
    client: new ApiClient("/api/v1", async (url) => {
      if (url.endsWith("/trace")) return json(traceJson);
      if (url.includes("/aircraft/")) return json(aircraftJson);
      if (url.endsWith("/session")) return new Response(null, { status: 204 });
      requests.push(url);
      if (net.offline) throw new TypeError("offline");
      return json(answer(url));
    }),
    now: () => nowS,
    timer: {
      set: (fn, ms) => {
        pending.set(++next, { at: nowS + ms / 1000, fn });
        return next;
      },
      clear: (h) => void pending.delete(h as number),
    },
  });
  vi.spyOn(Date, "now").mockImplementation(() => nowS * 1000);
  return {
    source,
    requests,
    net,
    /** The wall clock moves on without any timer running: the page is stopped. */
    sleep: (s: number) => void (nowS += s),
    /** Runs the timers that are due now, as the browser does after a pause. */
    async runDue() {
      for (;;) {
        const due = [...pending].find(([, t]) => t.at <= nowS);
        if (!due) break;
        pending.delete(due[0]);
        due[1].fn();
        await settle();
      }
    },
    /** Renders one frame: reads every aircraft's position, `dt` seconds later. */
    async frame(dt = 0) {
      nowS += dt;
      const t = nowS - source.renderDelayS();
      for (const f of source.flights()) f.position(t);
      await settle();
    },
  };
}

/** Polled once, drawn, then stopped for 5 minutes and resumed. */
async function slept() {
  const h = harness();
  h.source.subscribe(() => {});
  await settle();
  await h.frame();
  await h.frame(1);
  expect(h.source.flights().map((f) => f.icao24)).toEqual(IDS);
  h.sleep(SLEEP_S);
  h.source.resume(); // what the `visibilitychange` wiring calls
  return h;
}

/** The same with the app state on top; aircraft 3c6444 is selected. */
async function sleptApp(track: boolean) {
  const h = harness();
  const app = new Explorer(h.source);
  const off = app.connect();
  const frame = async (dt = 0) => {
    await h.frame(dt);
    app.tick(dt);
    app.syncFocus();
    await settle();
  };
  await settle();
  app.select(
    app.flights.find((f) => f.icao24 === "3c6444"),
    true,
  );
  if (track) app.track("3c6444");
  await frame();
  await frame(1);
  await h.runDue(); // the request for the new selection
  await frame(1);
  await frame(1);
  expect(app.selected?.icao24).toBe("3c6444");
  if (track) expect(app.scrub?.live).toBe(true);
  h.sleep(SLEEP_S);
  h.source.resume(); // what the `visibilitychange` wiring calls
  const end = () => {
    app.untrack();
    off();
  };
  return { ...h, app, frame, end };
}

describe("resume after 5 minutes without a poll (B-4)", () => {
  test("(a) the first frame keeps every aircraft until a poll is applied", async () => {
    const h = await slept();
    await h.frame();
    expect(h.requests).toHaveLength(1); // no answer applied since the pause
    expect(h.source.flights().map((f) => f.icao24)).toEqual(IDS);
  });

  test("(b) the selection survives the first frame and the next poll", async () => {
    const h = await sleptApp(false);
    await h.frame();
    expect(h.app.selected?.icao24).toBe("3c6444");
    await h.runDue();
    await h.frame();
    expect(h.app.selected?.icao24).toBe("3c6444");
    h.end();
  });

  test("(c) flight mode is on its aircraft again after the next poll", async () => {
    const h = await sleptApp(true);
    await h.frame();
    await h.runDue();
    await h.frame();
    await h.frame(1);
    expect(h.app.mode).toMatchObject({ kind: "flight", icao24: "3c6444" });
    expect(h.app.scrub?.live).toBe(true);
    expect(h.app.selected?.icao24).toBe("3c6444");
    h.end();
  });

  test("(d) the first request after the pause asks for a full snapshot, not a delta", async () => {
    const h = await slept();
    await h.frame();
    await h.runDue();
    expect(h.requests).toHaveLength(2);
    expect(h.requests[1]).toBe("/api/v1/live");
  });

  test("(e) the aircraft have their metadata after the next poll", async () => {
    const h = await slept();
    await h.frame();
    await h.runDue();
    await h.frame();
    const flights = h.source.flights();
    expect(flights.map((f) => f.icao24)).toEqual(IDS);
    expect(flights[0].meta).toEqual({
      model: "A320",
      from: "EDDF",
      to: "LEMD",
    });
  });

  test("the aircraft stand still until the snapshot, then are drawn from it", async () => {
    const h = await slept();
    const dlh = h.source.flights()[0];
    const t = () => full.server_time + 1 + SLEEP_S - h.source.renderDelayS();
    const before = dlh.position(t() - SLEEP_S);
    await h.frame();
    const held = dlh.position(t());
    expect([held.lat, held.lon, held.opacity]).toEqual([
      before.lat,
      before.lon,
      before.opacity,
    ]);
    await h.runDue();
    await h.frame();
    await h.frame(1);
    for (const f of h.source.flights())
      expect(f.position(t() + 1).opacity).toBeGreaterThan(0);
    // The snapshot's report: 8 s old, so it moved on from the old position.
    expect(h.source.flights()[0].position(t() + 1).lon).not.toBe(before.lon);
  });

  test("a delta that arrives first does not end the wait for the snapshot", async () => {
    const h = await slept();
    const now = full.server_time + 1 + SLEEP_S;
    h.source.onPoll({
      kind: "data",
      body: {
        ...full,
        epoch: full.epoch + 8,
        full: false,
        server_time: now,
        upd: { ...full.upd, id: [], t: [] },
        meta: {},
      },
      sentS: now,
      receivedS: now,
    });
    await h.frame();
    expect(h.source.flights().map((f) => f.icao24)).toEqual(IDS);
  });

  test("without an answer, the aircraft go after staleRemoveS as before", async () => {
    const h = await slept();
    h.net.offline = true;
    await h.frame();
    await h.runDue();
    await h.frame(119);
    expect(h.source.flights().map((f) => f.icao24)).toEqual(IDS);
    await h.frame(1);
    expect(h.source.flights()).toEqual([]);
    expect(h.source.feed().status).toBe("error");
  });

  test("a short pause changes nothing: no hold, no extra request", async () => {
    const h = harness();
    h.source.subscribe(() => {});
    await settle();
    await h.frame();
    h.sleep(20);
    h.source.resume();
    await h.runDue();
    expect(h.requests).toHaveLength(1);
    const dlh = h.source.flights()[0];
    const t = full.server_time + 20 - h.source.renderDelayS();
    // Time is not held: the aircraft moves between frames.
    expect(dlh.position(t + 5).lon).not.toBe(dlh.position(t).lon);
  });

  test("before the first poll, resume does nothing", async () => {
    const h = harness();
    h.source.resume();
    h.source.subscribe(() => {});
    await settle();
    expect(h.requests).toEqual(["/api/v1/live"]);
  });
});

/** A document whose `visibilityState` the test sets; `set` fires the event. */
function fakeDocument(state: DocumentVisibilityState) {
  const doc = Object.assign(new EventTarget(), { visibilityState: state });
  return {
    doc,
    set(next: DocumentVisibilityState) {
      doc.visibilityState = next;
      doc.dispatchEvent(new Event("visibilitychange"));
    },
  };
}

describe("paused while the tab is hidden, through visibilitychange (F-25)", () => {
  test("a page that loads hidden asks nothing until it is shown", async () => {
    const h = harness();
    const page = fakeDocument("hidden");
    const off = followVisibility(page.doc, h.source);
    h.source.subscribe(() => {});
    await settle();
    h.sleep(120);
    await h.runDue();
    expect(h.requests).toEqual([]);
    page.set("visible");
    await h.runDue();
    expect(h.requests).toEqual(["/api/v1/live"]);
    off();
  });

  test("hidden for 5 minutes: no request, then one full snapshot; the selection and flight mode survive", async () => {
    const h = harness();
    const page = fakeDocument("visible");
    const off = followVisibility(page.doc, h.source);
    const app = new Explorer(h.source);
    const disconnect = app.connect();
    const frame = async (dt = 0) => {
      await h.frame(dt);
      app.tick(dt);
      app.syncFocus();
      await settle();
    };
    await settle();
    app.select(
      app.flights.find((f) => f.icao24 === "3c6444"),
      true,
    );
    app.track("3c6444");
    await frame();
    await frame(1);
    await h.runDue(); // the request for the new selection
    await frame(1);
    const before = h.requests.length;
    page.set("hidden");
    for (let i = 0; i < 10; i++) {
      h.sleep(SLEEP_S / 10);
      await h.runDue(); // timers that a hidden tab still runs
    }
    expect(h.requests).toHaveLength(before);
    page.set("visible");
    await h.runDue();
    expect(h.requests).toHaveLength(before + 1);
    expect(h.requests.at(-1)).toBe("/api/v1/live?sel=3c6444");
    await frame();
    await frame(1);
    expect(app.selected?.icao24).toBe("3c6444");
    expect(app.mode).toMatchObject({ kind: "flight", icao24: "3c6444" });
    expect(h.source.flights()[0].meta).toEqual({
      model: "A320",
      from: "EDDF",
      to: "LEMD",
    });
    app.untrack();
    disconnect();
    off();
  });

  test("off() stops following the page", async () => {
    const h = harness();
    const page = fakeDocument("visible");
    followVisibility(page.doc, h.source)();
    h.source.subscribe(() => {});
    await settle();
    page.set("hidden");
    h.sleep(60);
    await h.runDue();
    expect(h.requests).toHaveLength(2);
  });
});
