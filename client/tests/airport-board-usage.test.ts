// F-18: the airport board costs no upstream request. It reads the whole-world
// feed that the globe overview already asks for: no box (so the server's
// focus lane, 1 OpenSky credit per poll, has no small area to follow), no
// /aircraft and no /trace, whatever airport it shows.
import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { ApiClient } from "../src/api/client.ts";
import type { LiveResponse } from "../src/api/types.ts";
import { LiveSource } from "../src/data/live/source.ts";
import type { BBox, FeedState } from "../src/domain/source.ts";
import { airportByCode } from "../src/features/flight-search/airports.ts";
import { NO_FILTERS } from "../src/features/flight-filter/filter.ts";
import type { Scene } from "../src/rendering/scene.ts";
import fullJson from "../../contracts/fixtures/v1/live-full.json";
import aircraftJson from "../../contracts/fixtures/v1/aircraft.json";
import traceJson from "../../contracts/fixtures/v1/trace.json";

const full = fullJson as LiveResponse;
const [FRA, MAD, LHR] = ["FRA", "MAD", "LHR"].map((c) => airportByCode(c)!);

let Explorer: typeof import("../src/state/explorer.svelte.ts").Explorer;
let AirportBoard: typeof import("../src/features/airport-board/board.svelte.ts").AirportBoard;
beforeAll(async () => {
  globalThis.matchMedia ??= (() => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof matchMedia;
  ({ Explorer } = await import("../src/state/explorer.svelte.ts"));
  ({ AirportBoard } =
    await import("../src/features/airport-board/board.svelte.ts"));
});
afterEach(() => vi.restoreAllMocks());

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200 });
const settle = () => new Promise((r) => setImmediate(r));

/**
 * The app on a fake clock and a recording fetch. The client's clock is
 * `skewS` ahead of the server's.
 */
function start(box: BBox | null, skewS = 0) {
  let nowS = full.server_time;
  const sent: { url: string; at: number }[] = [];
  const pending = new Map<number, { at: number; fn: () => void }>();
  let next = 0;
  vi.spyOn(Date, "now").mockImplementation(() => (nowS + skewS) * 1000);
  const source = new LiveSource({
    label: "test",
    client: new ApiClient("/api/v1", async (url) => {
      sent.push({ url: String(url), at: nowS });
      if (String(url).endsWith("/trace")) return json(traceJson);
      if (String(url).includes("/aircraft/")) return json(aircraftJson);
      const since = String(url).includes("since=");
      return json({
        ...full,
        epoch: full.epoch + Math.round(nowS - full.server_time),
        full: !since,
        server_time: nowS,
        upd: { ...full.upd, t: full.upd.t.map(() => Math.floor(nowS) - 8) },
        meta: since ? {} : full.meta,
      } satisfies LiveResponse);
    }),
    now: () => nowS + skewS,
    timer: {
      set: (fn, ms) => {
        pending.set(++next, { at: nowS + ms / 1000, fn });
        return next;
      },
      clear: (h) => void pending.delete(h as number),
    },
  });
  const app = new Explorer(source);
  const framed: unknown[] = [];
  app.scene = {
    viewBox: () => box,
    orbit: {
      frame: (...a: unknown[]) => framed.push(a),
      focus: () => {
        throw new Error("the board moved the camera");
      },
    },
  } as unknown as Scene;
  const off = app.connect();
  const board = new AirportBoard(app);
  /** `seconds` of frames at 2 fps; an open board refreshes on each. */
  async function frames(seconds: number) {
    for (let i = 0; i < seconds * 2; i++) {
      nowS += 0.5;
      const t = app.tick(0.5);
      for (const f of app.shownFlights) f.position(t);
      if (app.board) board.refresh();
      app.syncFocus();
      await settle();
      for (;;) {
        const due = [...pending].find(([, p]) => p.at <= nowS);
        if (!due) break;
        pending.delete(due[0]);
        due[1].fn();
        await settle();
      }
    }
  }
  return { app, board, sent, frames, framed, off, serverNow: () => nowS };
}

test("over the globe overview, opening, switching and refreshing the board changes no request", async () => {
  const session = async (use: boolean) => {
    const { app, board, sent, frames, off } = start(null);
    const listed = new Set<string>();
    const look = () =>
      board.view?.inbound.forEach((r) =>
        listed.add(`${app.board?.airport?.code} ${r.callsign}`),
      );
    await frames(5);
    for (const port of [FRA, MAD, LHR, FRA]) {
      if (use) app.openBoard(port);
      await frames(20);
      if (use) look();
    }
    if (use) app.closeBoard();
    await frames(35);
    off();
    vi.restoreAllMocks();
    return { sent, listed };
  };
  const without = await session(false);
  const withIt = await session(true);
  expect(without.sent.length).toBeGreaterThan(3);
  expect(withIt.listed).toEqual(new Set(["FRA RYR12KP", "MAD DLH4AB"]));
  expect(withIt.sent).toEqual(without.sent);
}, 30_000);

test("over a zoomed-in map, the board asks for the world: never for a box or an aircraft", async () => {
  const { app, sent, frames, off } = start([8.4, 49.9, 8.8, 50.2]);
  await frames(5);
  expect(sent.at(-1)!.url).toContain("bbox=");
  const before = sent.length;
  app.openBoard(FRA);
  await frames(2);
  // One request, soon: the area changed.
  expect(sent.slice(before).map((s) => s.url)).toEqual(["/api/v1/live"]);
  const opened = sent.length;
  for (const port of [MAD, LHR, FRA, MAD]) {
    app.openBoard(port);
    await frames(2);
  }
  expect(sent.length).toBe(opened); // switching asks nothing
  await frames(65);
  const polls = sent.slice(before);
  // Only the scheduled polls, every 30 s.
  expect(polls).toHaveLength(3);
  for (const { url } of polls)
    expect(url).toMatch(/^\/api\/v1\/live(\?since=\d+)?$/);
  app.closeBoard();
  await frames(2);
  expect(sent.at(-1)!.url).toContain("bbox=");
  off();
}, 30_000);

test("the board's times are real UTC times, whatever the client's clock says", async () => {
  const session = async (skewS: number) => {
    const { app, board, frames, off, serverNow } = start(null, skewS);
    await frames(40);
    app.openBoard(FRA);
    board.refresh();
    const { atS, behindS, inbound } = board.view!;
    // Server time, within the error of the clock estimate (half a frame).
    expect(Math.abs(atS - (serverNow() - behindS))).toBeLessThan(0.5);
    off();
    vi.restoreAllMocks();
    expect(inbound).toHaveLength(1);
    return inbound[0].eta!.atS;
  };
  const eta = await session(0);
  expect(await session(600)).toBeCloseTo(eta, 1);
  expect(await session(-600)).toBeCloseTo(eta, 1);
}, 30_000);

test("a row selects its aircraft on the map and closes the board", async () => {
  const { app, board, frames, framed, off } = start(null);
  await frames(40);
  app.deselect();
  app.openBoard(FRA);
  board.refresh();
  expect(board.view!.inbound.map((r) => r.icao24)).toEqual(["4ca1b2"]);
  board.select("4ca1b2");
  expect(app.selected?.icao24).toBe("4ca1b2");
  expect(app.board).toBeUndefined();
  expect(framed).toHaveLength(1); // the camera shows it, as from the search
  // One that left the feed meanwhile: the board stays.
  app.openBoard(FRA);
  board.select("ffffff");
  expect(app.selected?.icao24).toBe("4ca1b2");
  expect(app.board?.airport).toBe(FRA);
  off();
});

const quiet = (feed: Partial<FeedState>, coverage: BBox | null | undefined) => {
  const at = { lat: 50.2, lon: 8.57, altitude: 9000, heading: 180, speed: 300 };
  const flights = ["DLH1", "RYR2"].map((callsign, i) => ({
    icao24: `00000${i}`,
    callsign,
    meta: { from: "EGLL", to: "EDDF" },
    position: () => at,
  }));
  const app = new Explorer({
    label: "test",
    capabilities: { seek: false, speed: false },
    flights: () => flights,
    feed: () => ({ status: "ok", attribution: [], ...feed }),
    coverage: () => coverage,
    subscribe: () => () => {},
  });
  const board = new AirportBoard(app);
  app.openBoard(FRA);
  board.refresh();
  return { app, board };
};

test("the board says when its data is missing, partial or old", () => {
  const notes = (...a: Parameters<typeof quiet>) =>
    quiet(...a).board.view!.notes.join("\n");
  expect(notes({}, null)).not.toMatch(/Loading|Stale|Offline/);
  expect(notes({}, [5, 47, 12, 53])).toMatch(/Loading worldwide traffic/);
  expect(notes({ status: "connecting" }, undefined)).toMatch(
    /Waiting for the first live data/,
  );
  expect(notes({ status: "stale" }, null)).toMatch(/Stale data/);
  expect(notes({ status: "error" }, null)).toMatch(/Offline/);
});

test("a new airport never shows the previous airport's rows", () => {
  const { app, board } = quiet({}, null);
  expect(board.view!.inbound).toHaveLength(2);
  app.openBoard(MAD);
  expect(board.view).toBeUndefined(); // until the next refresh
  board.refresh();
  expect(board.view!.inbound).toEqual([]);
  app.closeBoard();
  expect(board.view).toBeUndefined();
});

test("the list has only the aircraft that pass the filters, and says so", () => {
  const { app, board } = quiet({}, null);
  app.setFilters({ ...NO_FILTERS, callsign: ["RYR"] });
  board.refresh();
  expect(board.view!.inbound.map((r) => r.callsign)).toEqual(["RYR2"]);
  expect(board.view!.notes.join()).toMatch(/filters/);
});

test("the board is live only, and a link opens it", () => {
  const { app } = quiet({}, null);
  expect(app.sharedView().board).toBe("FRA");
  app.closeBoard();
  expect(app.sharedView().board).toBeUndefined();
  app.restore({ board: "MAD" });
  expect(app.board?.airport?.code).toBe("MAD");
  app.restore({ board: "ZZZ9" }); // no such airport
  expect(app.board?.airport?.code).toBe("MAD");
  const sim = new Explorer({
    label: "sim",
    capabilities: { seek: true, speed: true },
    flights: () => [],
    subscribe: () => () => {},
  });
  sim.openBoard(FRA);
  expect(sim.board).toBeUndefined();
});
