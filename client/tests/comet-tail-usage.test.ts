// F-20 criterion 7: the comet tail costs no request. The same scripted
// session on a fake clock, with a recording fetch, sends the same requests
// (URL, parameters and time) with the tail drawn and without it.
import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { ApiClient } from "../src/api/client.ts";
import type { LiveResponse } from "../src/api/types.ts";
import { LiveSource } from "../src/data/live/source.ts";
import type { BBox } from "../src/domain/source.ts";
import { CometTail } from "../src/features/comet-tail/tail.ts";
import type { Scene } from "../src/rendering/scene.ts";
import fullJson from "../../contracts/fixtures/v1/live-full.json";
import aircraftJson from "../../contracts/fixtures/v1/aircraft.json";
import traceJson from "../../contracts/fixtures/v1/trace.json";

const full = fullJson as LiveResponse;

let Explorer: typeof import("../src/state/explorer.svelte.ts").Explorer;
beforeAll(async () => {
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

/** One request: its URL with parameters, and the fake clock when it was sent. */
interface Sent {
  url: string;
  at: number;
}

/** Runs the scripted session; returns every request and the tail's longest span. */
async function session(withTail: boolean) {
  let nowS = full.server_time;
  const sent: Sent[] = [];
  const pending = new Map<number, { at: number; fn: () => void }>();
  let next = 0;
  vi.spyOn(Date, "now").mockImplementation(() => nowS * 1000);
  const source = new LiveSource({
    label: "test",
    client: new ApiClient("/api/v1", async (url) => {
      sent.push({ url: String(url), at: nowS });
      if (String(url).endsWith("/trace")) return json(traceJson);
      if (String(url).includes("/aircraft/")) return json(aircraftJson);
      const since = String(url).includes("since=");
      // Every aircraft reports again, 8 s old, a little further east.
      const moved = nowS - full.server_time;
      return json({
        ...full,
        epoch: full.epoch + Math.round(moved),
        full: !since,
        server_time: nowS,
        upd: {
          ...full.upd,
          t: full.upd.t.map(() => Math.floor(nowS) - 8),
          lon: full.upd.lon.map((lon) => lon + (moved - 8) * 0.002),
        },
        meta: since ? {} : full.meta,
      } satisfies LiveResponse);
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
  const app = new Explorer(source);
  let box: BBox = [0, 40, 10, 50];
  // The scene's only part the session reaches: the area in view.
  app.scene = { viewBox: () => box } as unknown as Scene;
  const off = app.connect();
  const tail = new CometTail();
  let longest = 0;
  async function runDue() {
    for (;;) {
      const due = [...pending].find(([, t]) => t.at <= nowS);
      if (!due) break;
      pending.delete(due[0]);
      due[1].fn();
      await settle();
    }
  }
  /** `seconds` of frames at 10 fps, as the render loop draws them. */
  async function frames(seconds: number) {
    for (let i = 0; i < seconds * 10; i++) {
      nowS += 0.1;
      const t = app.tick(0.1);
      for (const f of app.shownFlights) f.position(t);
      const f = app.drawnSelected;
      const now = f?.position(t);
      if (withTail) {
        tail.record(f && !f.scrubbed ? f.icao24 : undefined, t, now);
        const runs = tail.runs();
        for (const run of runs)
          longest = Math.max(longest, run[run.length - 1].t - run[0].t);
      }
      app.syncFocus();
      await settle();
      await runDue();
    }
  }
  await settle();
  await frames(2);
  app.select(
    app.flights.find((f) => f.icao24 === "3c6444"),
    true,
  );
  await frames(70); // more than 60 s with the tail on
  box = [5, 45, 15, 55]; // move the view
  await frames(5);
  app.select(
    app.flights.find((f) => f.icao24 === "4ca1b2"),
    true,
  );
  await frames(10);
  app.select(
    app.flights.find((f) => f.icao24 === "3c6444"),
    true,
  ); // reselect
  await frames(10);
  app.deselect();
  await frames(10);
  off();
  return { sent, longest };
}

test("the tail adds, drops and moves no request (6, 7)", async () => {
  const without = await session(false);
  vi.restoreAllMocks();
  const withTail = await session(true);
  // The session is a real one: it polled /live often, and asked for routes.
  expect(
    without.sent.filter((s) => s.url.includes("/live")).length,
  ).toBeGreaterThan(5);
  expect(without.sent.some((s) => s.url.includes("sel=3c6444"))).toBe(true);
  // The tail was drawn, for up to its full 60 s.
  expect(withTail.longest).toBeGreaterThan(55);
  expect(withTail.longest).toBeLessThanOrEqual(60 + 1e-6);
  // Identical: same URLs, parameters (bbox, sel, since) and send times.
  expect(withTail.sent).toEqual(without.sent);
});
