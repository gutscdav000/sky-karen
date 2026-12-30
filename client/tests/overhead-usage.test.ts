// F-17: "What just flew over me?" costs no request. The same scripted session
// on a fake clock, with a recording fetch, sends the same requests (URL,
// parameters and time) with the feature in use and without it.
import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { ApiClient } from "../src/api/client.ts";
import type { LiveResponse } from "../src/api/types.ts";
import { LiveSource } from "../src/data/live/source.ts";
import type { BBox } from "../src/domain/source.ts";
import { NO_FILTERS } from "../src/features/flight-filter/filter.ts";
import { circleCoverage } from "../src/features/overhead/nearby.ts";
import type { WorkerLike } from "../src/motion/worker/client.ts";
import { PerspectiveCamera } from "three";
import { OrbitCamera } from "../src/rendering/camera/orbit.ts";
import {
  boxAround,
  visibleHalfAngle,
} from "../src/rendering/camera/view-box.ts";
import type { Scene } from "../src/rendering/scene.ts";
import { fakeWorker } from "./fake-worker.ts";
import fullJson from "../../contracts/fixtures/v1/live-full.json";
import aircraftJson from "../../contracts/fixtures/v1/aircraft.json";
import traceJson from "../../contracts/fixtures/v1/trace.json";

const full = fullJson as LiveResponse;

let Explorer: typeof import("../src/state/explorer.svelte.ts").Explorer;
let Overhead: typeof import("../src/features/overhead/overhead.svelte.ts").Overhead;
beforeAll(async () => {
  globalThis.matchMedia ??= (() => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof matchMedia;
  ({ Explorer } = await import("../src/state/explorer.svelte.ts"));
  ({ Overhead } = await import("../src/features/overhead/overhead.svelte.ts"));
});
afterEach(() => vi.restoreAllMocks());

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200 });
const settle = () => new Promise((r) => setTimeout(r, 0));
/** One rendered frame: the app's tick, then every aircraft drawn at its time. */
function render(app: import("../src/state/explorer.svelte.ts").Explorer) {
  const t = app.tick(0);
  for (const f of app.flights) f.position(t);
}
const FRANKFURT = { lat: 50.05, lon: 8.6, accuracyM: 20 };

/** Runs the scripted session; returns every request and what the panel listed. */
async function session(feature: boolean) {
  let nowS = full.server_time;
  const sent: { url: string; at: number }[] = [];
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
      return json({
        ...full,
        epoch: full.epoch + Math.round(nowS - full.server_time),
        full: !since,
        server_time: nowS,
        upd: { ...full.upd, t: full.upd.t.map(() => Math.floor(nowS) - 8) },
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
  let box: BBox = [5, 47, 12, 53];
  app.scene = {
    viewBox: () => box,
    orbit: new OrbitCamera(),
  } as unknown as Scene;
  const off = app.connect();
  const overhead = new Overhead(app);
  const listed: string[][] = [];
  const coverage = new Set<string>();
  /** `seconds` of frames at 10 fps; the panel reads its list on each. */
  async function frames(seconds: number) {
    for (let i = 0; i < seconds * 10; i++) {
      nowS += 0.1;
      const t = app.tick(0.1);
      for (const f of app.shownFlights) f.position(t);
      if (feature) {
        const view = overhead.view;
        listed.push(view?.candidates.map((c) => c.icao24) ?? []);
        if (view) coverage.add(view.coverage);
      }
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
  const use = (step: () => void) => {
    if (feature) step();
  };
  await settle();
  await frames(5);
  use(() => overhead.locate(FRANKFURT));
  use(() => overhead.toggle());
  await frames(35);
  use(() => (overhead.radiusMi = 50));
  await frames(5);
  use(() => (overhead.radiusMi = 25));
  use(() => overhead.locate({ ...FRANKFURT, lat: 40.4, lon: -3.7 })); // far away
  await frames(35);
  use(() => overhead.locate(FRANKFURT));
  box = [8.4, 49.9, 8.8, 50.2]; // zoom in: the box, not the circle, is asked for
  await frames(5);
  use(() => (overhead.radiusMi = 50));
  await frames(35);
  // Selecting from the panel is the same as selecting the aircraft in search.
  if (feature) overhead.select("3c6444");
  else
    app.select(
      app.flights.find((f) => f.icao24 === "3c6444"),
      true,
    );
  expect(app.selected?.icao24).toBe("3c6444");
  await frames(10);
  use(() => overhead.locate(undefined)); // revoked
  await frames(35);
  off();
  return { sent, listed, coverage };
}

test("the feature adds, drops and moves no request", async () => {
  const without = await session(false);
  vi.restoreAllMocks();
  const withIt = await session(true);
  // The session is a real one: it polled, moved its box and selected.
  expect(
    without.sent.filter((s) => s.url.includes("/live")).length,
  ).toBeGreaterThan(5);
  expect(
    new Set(without.sent.map((s) => /bbox=([^&]*)/.exec(s.url)?.[1])).size,
  ).toBeGreaterThan(2);
  expect(without.sent.some((s) => s.url.includes("sel=3c6444"))).toBe(true);
  // The feature was in use: it listed aircraft, and none far away or revoked.
  expect(withIt.listed.some((l) => l.includes("3c6444"))).toBe(true);
  expect(withIt.listed.at(-1)).toEqual([]);
  expect(withIt.coverage).toEqual(new Set(["full", "none", "partial"]));
  // Identical: same URLs, parameters (bbox, sel, since) and send times.
  expect(withIt.sent).toEqual(without.sent);
}, 30_000); // minutes of frames: about 4 s alone, more on a busy machine

test("live mode with a location only; losing it clears the list", async () => {
  const flights = full.upd.id.map((icao24, i) => ({
    icao24,
    callsign: icao24,
    position: () => ({
      lat: full.upd.lat[i],
      lon: full.upd.lon[i],
      altitude: 1000,
      heading: 0,
    }),
  }));
  const source = (live: boolean) => ({
    label: "test",
    capabilities: { seek: !live, speed: !live },
    flights: () => flights,
    subscribe: () => () => {},
    trace: () => new Promise<never>(() => {}),
  });
  const app = new Explorer(source(true));
  const overhead = new Overhead(app);
  expect(overhead.available).toBe(false);
  overhead.toggle();
  expect(overhead.open).toBe(false);
  overhead.locate(FRANKFURT);
  expect(overhead.available).toBe(true);
  expect(overhead.radiusMi).toBe(25);
  expect(overhead.view).toBeUndefined(); // closed: no work
  overhead.toggle();
  expect(overhead.view?.candidates).toHaveLength(3);
  // An aircraft that left the feed cannot be selected.
  app.deselect();
  overhead.select("ffffff");
  expect(app.selected).toBeUndefined();
  overhead.locate(undefined);
  expect(overhead.available).toBe(false);
  expect(overhead.view).toBeUndefined();
  expect(overhead.open).toBe(false);
  overhead.locate(FRANKFURT);
  expect(overhead.view?.candidates).toHaveLength(3);
  // Flight mode shows one aircraft's history, not the live sky.
  app.track("3c6444");
  expect(overhead.available).toBe(false);
  // The simulator has fictional aircraft.
  const sim = new Overhead(new Explorer(source(false)));
  sim.locate(FRANKFURT);
  expect(sim.available).toBe(false);
});

test("the list leaves out the aircraft that a filter hides (F-23)", () => {
  const at = { lat: 50.05, lon: 8.6, altitude: 1000, heading: 0 };
  const flights = ["DLH1", "RYR2"].map((callsign, i) => ({
    icao24: `00000${i}`,
    callsign,
    position: () => at,
  }));
  const app = new Explorer({
    label: "test",
    capabilities: { seek: false, speed: false },
    flights: () => flights,
    feed: () => ({ status: "ok", attribution: [] }),
    subscribe: () => () => {},
  });
  const overhead = new Overhead(app);
  const listed = () => overhead.view?.candidates.map((c) => c.callsign);
  overhead.locate(FRANKFURT);
  overhead.toggle();
  expect(listed()).toHaveLength(2);
  app.setFilters({ ...NO_FILTERS, callsign: ["RYR"] });
  expect(listed()).toEqual(["RYR2"]);
  // An empty list names the filters: the sky is not empty.
  app.setFilters({ ...NO_FILTERS, callsign: ["NOBODY"] });
  expect(listed()).toEqual([]);
  expect(overhead.view?.empty).toBe(
    "No aircraft that pass your filters within 25 miles of you right now.",
  );
  app.resetFilters();
  expect(listed()).toHaveLength(2);
});

test("telemetry reports the track only if the feed has one", () => {
  const s = new LiveSource({
    label: "test",
    client: new ApiClient("/api/v1", () => Promise.reject(new Error("unused"))),
  });
  expect(s.coverage()).toBeUndefined();
  s.onPoll({
    kind: "data",
    body: full,
    bbox: [5, 47, 12, 53],
    sentS: full.server_time,
    receivedS: full.server_time,
  });
  expect(s.coverage()).toEqual([5, 47, 12, 53]);
  const t = full.server_time - s.renderDelayS();
  const [dlh, , parked] = s.flights();
  expect(dlh.telemetry!(t).track).toBeCloseTo(271.2, 0);
  expect(parked.telemetry!(t).track).toBeUndefined();
});

test("the coverage is the box as sent, not the unrounded one", async () => {
  const urls: string[] = [];
  const s = new LiveSource({
    label: "test",
    client: new ApiClient("/api/v1", async (url) => {
      urls.push(String(url));
      return json(full);
    }),
    timer: { set: () => 0, clear: () => {} },
  });
  // Padded by 20 %, this view gives a north edge of 0.364°, sent as 0.36°.
  s.focus({ bbox: [-0.8, -0.8, 0.8, 0.17], sel: null });
  const off = s.subscribe(() => {});
  await settle();
  off();
  const sent = new URL(urls[0], "http://x").searchParams.get("bbox")!;
  const box = s.coverage()!;
  expect(box).toEqual(sent.split(",").map(Number));
  // A 25-mile circle at (0, 0) reaches 0.362° north: past the box.
  const fix = { lat: 0, lon: 0, accuracyM: 20 };
  expect(circleCoverage(box, fix, 25)).toBe("partial");
});

test("a new flight of an aircraft does not show the previous flight's loaded route", async () => {
  let nowS = full.server_time;
  vi.spyOn(Date, "now").mockImplementation(() => nowS * 1000);
  const s = new LiveSource({
    label: "test",
    client: new ApiClient("/api/v1", async () => json(aircraftJson)),
    now: () => nowS,
    timer: { set: () => 0, clear: () => {} },
  });
  const data = (body: LiveResponse) =>
    s.onPoll({
      kind: "data",
      body,
      bbox: null,
      sentS: body.server_time,
      receivedS: body.server_time,
    });
  const app = new Explorer(s);
  const overhead = new Overhead(app);
  overhead.locate(FRANKFURT);
  overhead.toggle();
  const flightA = structuredClone(full);
  flightA.meta = {};
  const off = app.connect();
  data(flightA);
  nowS += s.renderDelayS(); // the drawn time reaches the first positions
  for (const f of s.flights()) f.position(app.tick(0));
  nowS += 5; // they have faded in
  await s.details("3c6444");
  const row = () => {
    render(app);
    return overhead.view?.candidates.find((c) => c.icao24 === "3c6444");
  };
  expect(row()?.route).toBe("FRA → MAD");
  const flightB = structuredClone(flightA);
  flightB.epoch++;
  flightB.upd.cs[0] = "DLH7XY";
  data(flightB);
  expect(row()).toMatchObject({ callsign: "DLH7XY", operator: "Lufthansa" });
  expect(row()?.route).toBeUndefined();
  off();
});

test("a report the feed flags stale gives no projection, though the model still moves the aircraft", async () => {
  const reportS = full.server_time - 5;
  let nowS = full.server_time;
  vi.spyOn(Date, "now").mockImplementation(() => nowS * 1000);
  let requests = 0;
  const s = new LiveSource({
    label: "test",
    client: new ApiClient("/api/v1", async () => {
      requests++;
      return new Promise<never>(() => {});
    }),
    now: () => nowS,
    timer: { set: () => 0, clear: () => {} },
  });
  // Eastbound at 450 kt, reported right over the user.
  const poll = (stale: 0 | 1) =>
    s.onPoll({
      kind: "data",
      body: {
        ...full,
        epoch: full.epoch + stale,
        server_time: nowS,
        upd: {
          id: ["3c6444"],
          cs: ["DLH4AB"],
          t: [reportS],
          lat: [FRANKFURT.lat],
          lon: [FRANKFURT.lon],
          alt: [10668],
          gs: [231.5],
          trk: [90],
          vr: [0],
          gnd: [0],
          src: [0],
          stale: [stale],
        },
      },
      bbox: null,
      sentS: nowS,
      receivedS: nowS,
    });
  const app = new Explorer(s);
  const overhead = new Overhead(app);
  overhead.locate(FRANKFURT);
  overhead.toggle();
  const off = app.connect();
  const row = () => {
    render(app);
    return overhead.view?.candidates.find((c) => c.icao24 === "3c6444");
  };
  poll(0);
  row();
  nowS = reportS + 59;
  row();
  nowS = reportS + 64;
  // Drawn 35 s late: 29 s of dead reckoning, and the pass was 64 s ago.
  expect(row()?.motion).toBe("predicted");
  expect(row()?.closest?.agoS).toBeCloseTo(64, 0);
  // The same report again, now flagged: no fresher position for 60 s.
  nowS = reportS + 65;
  poll(1);
  const flagged = row();
  expect(flagged).toMatchObject({ icao24: "3c6444", motion: "stale" });
  expect(flagged?.closest).toBeUndefined();
  // A list computed later does not bring the projection back.
  nowS += 5;
  expect(row()).toMatchObject({ motion: "stale", closest: undefined });
  expect(requests).toBe(1); // the first poll only
  off();
});

const NO_AIRCRAFT = Object.fromEntries(
  Object.keys(full.upd).map((k) => [k, []]),
) as unknown as LiveResponse["upd"];

/** The open panel over one eastbound aircraft at `gs` m/s, over the user at `passS`. */
function oneAircraft(
  passS: number,
  gs: number,
  motionWorker?: () => WorkerLike,
) {
  let nowS = passS;
  let epoch = 0;
  let requests = 0;
  vi.spyOn(Date, "now").mockImplementation(() => nowS * 1000);
  const source = new LiveSource({
    label: "test",
    motionWorker,
    client: new ApiClient("/api/v1", async (url) => {
      if (!url.endsWith("/session")) requests++;
      return new Promise<never>(() => {});
    }),
    now: () => nowS,
    timer: { set: () => 0, clear: () => {} },
  });
  const app = new Explorer(source);
  const overhead = new Overhead(app);
  overhead.locate(FRANKFURT);
  overhead.toggle();
  const off = app.connect();
  const lonPerS = gs / (111_195.08 * Math.cos((FRANKFURT.lat * Math.PI) / 180));
  return {
    app,
    source,
    overhead,
    off,
    requests: () => requests,
    at: (s: number) => void (nowS = s),
    /** A full snapshot now, with a report `ageS` old, asked for `latencyS` ago. */
    poll(nextPollS: number, ageS = 5, latencyS = 0, empty = false) {
      const t = nowS - ageS;
      source.onPoll({
        kind: "data",
        body: {
          ...full,
          epoch: ++epoch,
          server_time: nowS,
          next_poll_s: nextPollS,
          upd: empty
            ? NO_AIRCRAFT
            : {
                id: ["3c6444"],
                cs: ["DLH4AB"],
                t: [t],
                lat: [FRANKFURT.lat],
                lon: [FRANKFURT.lon + (t - passS) * lonPerS],
                alt: [10668],
                gs: [gs],
                trk: [90],
                vr: [0],
                gnd: [0],
                src: [0],
                stale: [0],
              },
        },
        bbox: null,
        sentS: nowS - latencyS,
        receivedS: nowS,
      });
    },
    row: () => overhead.view?.candidates.find((c) => c.icao24 === "3c6444"),
  };
}

test.each([
  [60, 120],
  [120, 60],
])(
  "poll interval %i s to %i s: the approach time stays right while the draw delay moves",
  (from, to) => {
    const pass = full.server_time;
    const h = oneAircraft(pass, 60);
    // Reports from before the pass on, each on the true path.
    let now = pass - 200;
    for (; now <= pass + 160; now += 20) {
      h.at(now);
      h.poll(from);
      render(h.app);
    }
    now -= 20;
    expect(h.overhead.view!.behindS).toBeCloseTo(from + 5, 0);
    expect(h.row()!.closest!.agoS).toBeCloseTo(160, -0.5);
    // At once after the change, before the next frame, and all the way on.
    h.poll(to);
    expect(h.overhead.view!.behindS).toBeCloseTo(from + 5, 0);
    expect(Math.abs(h.row()!.closest!.agoS - 160)).toBeLessThan(2);
    for (let i = 1; i <= 24; i++) {
      now += 5;
      h.at(now);
      if (i % 4 === 0) h.poll(to);
      render(h.app);
      const { closest } = h.row()!;
      expect(
        Math.abs(closest!.agoS - (now - pass)),
        `${now - pass}`,
      ).toBeLessThan(2);
    }
    h.off();
  },
);

test("just after a longer poll interval, an aircraft still approaching has not passed", () => {
  const pass = full.server_time;
  const h = oneAircraft(pass, 200);
  for (let now = pass - 200; now <= pass - 25; now += 25) {
    h.at(now);
    h.poll(60);
    render(h.app);
  }
  // 25 s before the pass, drawn 65 s late: 18 km away.
  h.poll(120);
  expect(h.row()!.distanceMi).toBeCloseTo(11.18, 0);
  expect(h.row()!.closest).toBeUndefined();
  h.off();
});

test("after a long pause, held positions are stale until the snapshot arrives", () => {
  const pass = full.server_time;
  const h = oneAircraft(pass, 100);
  for (let now = pass - 40; now <= pass + 60; now += 20) {
    h.at(now);
    h.poll(30);
    render(h.app);
  }
  expect(h.row()!.closest!.agoS).toBeCloseTo(60, 0);
  h.source.pause();
  h.at(pass + 160);
  h.source.resume();
  render(h.app);
  // 160 s ago is recent, but nothing was reported since the pause.
  expect(h.row()).toMatchObject({ motion: "stale", closest: undefined });
  expect(h.overhead.view!.notes[0]).toMatch(/^Waiting for new positions/);
  expect(h.overhead.view!.behindS).toBeCloseTo(135, 0);
  h.overhead.locate({ ...FRANKFURT, lat: 40 });
  expect(h.overhead.view!.empty).toBe("No up-to-date aircraft to show.");
  h.overhead.locate(FRANKFURT);
  h.poll(30);
  render(h.app);
  expect(h.overhead.view!.notes).toEqual([]);
  expect(h.requests()).toBe(1); // the pause and the panel ask for nothing here
  h.off();
});

/** The motion worker, over the user at `pass`, paused 60 s later and held since `pass + resumeS`. */
function heldWorker(pass: number, resumeS: number) {
  const w = fakeWorker();
  const h = oneAircraft(pass, 250, () => w.worker);
  /** One rendered frame at `now`; the worker answers after it. */
  const frame = (now: number) => {
    h.at(now);
    render(h.app);
    const row = h.row();
    w.pump();
    return row;
  };
  for (let now = pass - 60; now <= pass + 60; now += 0.1) {
    h.at(now);
    if (Math.round((now - pass) * 10) % 200 === 0) h.poll(30);
    frame(now);
  }
  expect(h.source.motionMode()).toBe("worker");
  expect(h.row()!.closest!.agoS).toBeCloseTo(60, 0);
  h.source.pause();
  h.at(pass + resumeS);
  h.source.resume();
  expect(frame(pass + resumeS)).toMatchObject({ motion: "stale" });
  return { ...h, frame, worker: w.worker, alter: w.alter };
}

test("with the motion worker, positions stay held until a frame has the snapshot", () => {
  const pass = full.server_time;
  const h = heldWorker(pass, 260);
  h.at(pass + 260.1);
  h.poll(30);
  // The worker's last frame is still the one from before the pause.
  expect(h.row()).toMatchObject({ motion: "stale", closest: undefined });
  expect(h.overhead.view!.notes[0]).toMatch(/^Waiting for new positions/);
  let row = h.frame(pass + 260.1);
  expect(row).toMatchObject({ motion: "stale", closest: undefined });
  h.overhead.locate({ ...FRANKFURT }); // ranks again
  expect(h.row()).toMatchObject({ motion: "stale", closest: undefined });
  // The new frame puts it 35 miles away: gone at once, not at the next refresh.
  for (let i = 2; i <= 4; i++) row = h.frame(pass + 260 + i / 10);
  expect(row).toBeUndefined();
  expect(h.overhead.view!.notes).toEqual([]);
  h.overhead.radiusMi = 50;
  expect(h.row()!.distanceMi).toBeCloseTo((225 * 250) / 1609.344, 0);
  h.off();
});

test("with the motion worker, a hold that runs out brings no projection back", () => {
  const pass = full.server_time;
  const h = heldWorker(pass, 130); // until pass + 250: still "recent"
  for (let s = 130.5; s < 600; s += 0.5) {
    h.overhead.locate({ ...FRANKFURT }); // ranks again
    expect(h.frame(pass + s)?.closest, `${s}`).toBeUndefined();
  }
  expect(h.row()).toBeUndefined();
  h.off();
});

/**
 * A phone with the details sheet open and a wide trace framed: the real
 * camera, laid out again whenever the sheet or the screen changes. The user
 * turns the phone and folds the sheet; with `useList`, also uses the list.
 */
async function phoneSession(useList: boolean) {
  let nowS = full.server_time;
  const sent: { url: string; at: number }[] = [];
  const views: unknown[] = [];
  const pending = new Map<number, { at: number; fn: () => void }>();
  let next = 0;
  vi.spyOn(Date, "now").mockImplementation(() => nowS * 1000);
  const source = new LiveSource({
    label: "test",
    client: new ApiClient("/api/v1", async (url) => {
      sent.push({ url: String(url), at: nowS });
      return json({ ...full, epoch: sent.length, server_time: nowS });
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
  app.compact = true;
  app.collapsed = false;
  let portrait = true;
  const camera = new PerspectiveCamera(42, 320 / 568, 0.001, 100);
  const orbit = new OrbitCamera();
  // As in MapViewport and scene.ts: the sheet leaves this much of the map.
  const layoutCamera = () => {
    const [w, h] = portrait ? [320, 568] : [568, 320];
    camera.aspect = w / h;
    orbit.resize(
      camera,
      w,
      h,
      portrait
        ? { left: 12, right: 308, top: 100, bottom: app.collapsed ? 420 : 254 }
        : { left: 214, right: 504, top: 58, bottom: 200 },
    );
  };
  const viewBox = () => {
    const { lon, lat, range } = orbit.pose;
    const half = Math.atan(
      Math.tan((21 * Math.PI) / 180) * Math.hypot(1, camera.aspect),
    );
    const deg = 180 / Math.PI;
    return boxAround(lon * deg, lat * deg, visibleHalfAngle(range, half) * deg);
  };
  app.scene = { orbit, layoutCamera, viewBox } as unknown as Scene;
  layoutCamera();
  orbit.frame(
    [
      // Fitted above the open sheet the view is the whole world; above the
      // collapsed one it would be a box, which is a new request.
      { lon: 8, lat: 40, altitude: 0 },
      { lon: 8, lat: 47, altitude: 0 },
      { lon: 8, lat: 54, altitude: 0 },
    ],
    false,
  );
  const off = app.connect();
  const overhead = new Overhead(app);
  overhead.locate(FRANKFURT);
  let collapsed = app.collapsed;
  let listed = 0;
  for (let i = 0; i < 600; i++) {
    nowS += 0.1;
    if (useList && [50, 100, 250, 350].includes(i)) overhead.toggle();
    if (i === 150 || i === 200 || i === 300 || i === 400) {
      portrait = !portrait;
      layoutCamera();
    }
    if (i === 450) app.collapsed = true;
    if (i === 550) app.collapsed = false;
    if (app.collapsed !== collapsed) {
      collapsed = app.collapsed;
      layoutCamera();
    }
    app.tick(0.1);
    if (overhead.view) listed++;
    app.syncFocus();
    views.push([app.collapsed, orbit.view]);
    await settle();
    for (const [k, p] of [...pending])
      if (p.at <= nowS) {
        pending.delete(k);
        p.fn();
        await settle();
      }
  }
  expect(listed).toBe(useList ? 150 : 0);
  off();
  return { sent, views };
}

test("on a phone, the list changes neither the sheet, the camera nor a request", async () => {
  const without = await phoneSession(false);
  vi.restoreAllMocks();
  expect(await phoneSession(true)).toEqual(without);
  // The session is a real one: folding the sheet asked for another area.
  expect(without.sent.some((r) => r.url.includes("bbox="))).toBe(true);
});

test("selecting a row far away polls for the selection and then once for the new area", async () => {
  let nowS = full.server_time;
  const sent: string[] = [];
  const pending = new Map<number, { at: number; fn: () => void }>();
  let next = 0;
  vi.spyOn(Date, "now").mockImplementation(() => nowS * 1000);
  vi.spyOn(performance, "now").mockImplementation(() => nowS * 1000);
  const source = new LiveSource({
    label: "test",
    client: new ApiClient("/api/v1", async (url) => {
      if (String(url).includes("/aircraft/")) return json(aircraftJson);
      if (String(url).endsWith("/trace")) return json(traceJson);
      sent.push(String(url));
      return json({ ...full, epoch: sent.length, server_time: nowS });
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
  const camera = new PerspectiveCamera(42, 1440 / 900, 0.001, 100);
  const orbit = new OrbitCamera();
  orbit.resize(camera, 1440, 900);
  orbit.setView({ lon: 151, lat: -34, range: 2, tilt: 0 });
  const viewBox = () => {
    const half = Math.atan(
      Math.tan((21 * Math.PI) / 180) * Math.hypot(1, camera.aspect),
    );
    const { lon, lat, range } = orbit.pose;
    const deg = 180 / Math.PI;
    return boxAround(lon * deg, lat * deg, visibleHalfAngle(range, half) * deg);
  };
  app.scene = { orbit, viewBox } as unknown as Scene;
  const off = app.connect();
  const overhead = new Overhead(app);
  overhead.locate(FRANKFURT);
  async function frames(seconds: number) {
    for (let i = 0; i < seconds * 60; i++) {
      nowS += 1 / 60;
      const t = app.tick(1 / 60);
      for (const f of app.flights) f.position(t);
      orbit.apply(camera);
      app.syncFocus();
      await settle();
      for (const [k, p] of [...pending])
        if (p.at <= nowS) {
          pending.delete(k);
          p.fn();
          await settle();
        }
    }
  }
  await frames(3);
  const before = sent.length;
  overhead.select("3c6444");
  await frames(5);
  // The usual poll for a selection, then one for the area where the camera
  // ended: none for the areas on the way.
  const asked = sent
    .slice(before)
    .map((url) => new URL(url, "http://x").searchParams);
  expect(asked.map((q) => q.get("sel"))).toEqual(["3c6444", "3c6444"]);
  expect(asked[0].get("bbox")).toBeNull();
  const query = asked[1];
  const [w, s, e, n] = query.get("bbox")!.split(",").map(Number);
  const { lon, lat } = orbit.view;
  expect(w < lon && lon < e && s < lat && lat < n).toBe(true);
  // The padded final view is 9.5° high. A box asked for just before the end
  // still serves until its area is twice that (`SHRINK_RATIO`).
  expect(n - s).toBeLessThan(9.6 * Math.SQRT2);
  off();
});

test("between frames, the list asks the motion worker for nothing", () => {
  /** Everything the worker is sent in 4 s at 30 fps. */
  function messages(useList: boolean) {
    const w = fakeWorker();
    const h = oneAircraft(full.server_time, 250, () => w.worker);
    h.overhead.close();
    const start = full.server_time - 60;
    for (let i = 0; i < 120; i++) {
      h.at(start + i / 30);
      if (i === 0) h.poll(30);
      render(h.app);
      w.pump();
      if (!useList) continue;
      h.at(start + i / 30 + 0.016);
      if (i === 15) h.overhead.toggle();
      if (i === 60) h.overhead.radiusMi = 50;
      if (i === 90) h.overhead.locate({ ...FRANKFURT, lat: 50.1 });
      void h.overhead.view;
      w.pump();
    }
    h.off();
    return w.sent.map((m) =>
      m.type === "draw" ? { type: m.type, serverNow: m.serverNow } : m.type,
    );
  }
  const without = messages(false);
  vi.restoreAllMocks();
  expect(messages(true)).toEqual(without);
  expect(without.length).toBeGreaterThan(100);
});

test("opening the list just before a late report does not drop the selection", async () => {
  const reportS = full.server_time;
  const h = oneAircraft(reportS, 250);
  h.overhead.close();
  h.at(reportS + 5);
  h.poll(30);
  render(h.app);
  // The model drops the aircraft at the first frame past its removal time.
  let last = reportS + 5;
  for (
    let now = last;
    h.source.flights().length && now < reportS + 400;
    now += 0.02
  ) {
    last = now;
    h.at(now);
    render(h.app);
  }
  expect(h.source.flights()).toEqual([]);
  h.off();
  vi.restoreAllMocks();

  const k = oneAircraft(reportS, 250);
  k.overhead.close();
  k.at(reportS + 5);
  k.poll(30);
  render(k.app);
  k.app.select(k.app.flights[0], true);
  k.at(last - 0.02);
  render(k.app);
  expect(k.app.selected?.icao24).toBe("3c6444");
  k.at(last + 0.005); // between two frames
  k.overhead.toggle();
  expect(k.overhead.view).toBeDefined();
  await settle(); // the source reports a dropped aircraft a moment later
  expect(k.app.selected?.icao24).toBe("3c6444");
  k.poll(30);
  k.at(last + 0.02);
  render(k.app);
  await settle();
  expect(k.app.selected?.icao24).toBe("3c6444");
  k.off();
});

test("reading the list between frames leaves the server clock as it is", () => {
  /** Where the aircraft is drawn at 10 fps, over two slow responses. */
  function drawn(useList: boolean) {
    const start = full.server_time - 60;
    const h = oneAircraft(full.server_time, 250);
    const at: unknown[] = [];
    for (let i = 0; i <= 300; i++) {
      h.at(start + i / 10);
      if (i === 0 || i === 100 || i === 200) h.poll(30, 5, i / 1000);
      const t = h.app.tick(0);
      at.push(h.app.flights[0].position(t).unit);
      h.at(start + i / 10 + 0.09);
      if (useList) {
        h.overhead.locate({ ...FRANKFURT, accuracyM: i }); // ranks again
        expect(h.overhead.view).toBeDefined();
      }
    }
    h.off();
    vi.restoreAllMocks();
    return at;
  }
  expect(drawn(true)).toEqual(drawn(false));
});

test("a worker frame that is rejected after a pause leaves the old one held", () => {
  const pass = full.server_time;
  const h = heldWorker(pass, 130);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  h.at(pass + 130.1);
  h.poll(30);
  h.alter((m) => (m.type === "frame" ? { ...m, from: m.from + 1 } : m));
  h.frame(pass + 130.1);
  h.at(pass + 130.2);
  render(h.app); // rejects the frame, and still shows the last good one
  expect(h.source.motionMode()).toBe("main");
  h.overhead.locate({ ...FRANKFURT });
  expect(h.row()).toMatchObject({ motion: "stale", closest: undefined });
  expect(warn).toHaveBeenCalled();
  h.off();
});

test.each(["main", "worker"])(
  "an empty snapshot after a pause ends the hold, though nothing is drawn (%s)",
  (mode) => {
    const h = oneAircraft(
      full.server_time,
      250,
      mode === "worker" ? () => fakeWorker().worker : undefined,
    );
    h.poll(30, 5, 0, true);
    render(h.app);
    h.source.pause();
    h.at(full.server_time + 200);
    h.source.resume();
    render(h.app);
    expect(h.overhead.view!.notes[0]).toMatch(/^Waiting for new positions/);
    h.poll(30, 5, 0, true);
    render(h.app);
    expect(h.overhead.view).toMatchObject({
      notes: [],
      empty: "No aircraft in the live data within 25 miles of you right now.",
    });
    h.off();
  },
);

test("a worker that fails after a pause leaves its old frame marked as held", () => {
  const pass = full.server_time;
  const h = heldWorker(pass, 260);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  h.at(pass + 260.1);
  h.poll(30);
  h.worker.post = () => {
    throw new Error("gone");
  };
  render(h.app); // fails, and still shows the worker's last frame
  expect(h.source.motionMode()).toBe("main");
  h.overhead.locate({ ...FRANKFURT });
  expect(h.row()).toMatchObject({ motion: "stale", closest: undefined });
  expect(h.overhead.view!.notes[0]).toMatch(/^Waiting for new positions/);
  h.at(pass + 260.2);
  render(h.app); // the main thread's model draws the snapshot: 35 miles away
  h.at(pass + 260.3);
  render(h.app); // the next tick sees it
  expect(h.row()).toBeUndefined();
  expect(h.overhead.view!.notes).toEqual([]);
  expect(warn).toHaveBeenCalled();
  h.off();
});

test.each(["main", "worker"])(
  "new aircraft that are not drawn yet are no empty sky (%s)",
  (mode) => {
    const start = full.server_time;
    let nowS = start;
    vi.spyOn(Date, "now").mockImplementation(() => nowS * 1000);
    const w = fakeWorker();
    const source = new LiveSource({
      label: "test",
      motionWorker: mode === "worker" ? () => w.worker : undefined,
      client: new ApiClient("/api/v1", () => new Promise<never>(() => {})),
      now: () => nowS,
      timer: { set: () => 0, clear: () => {} },
    });
    const app = new Explorer(source);
    const overhead = new Overhead(app);
    overhead.locate(FRANKFURT);
    overhead.toggle();
    const off = app.connect();
    let epoch = 0;
    /** A snapshot of aircraft that stand at these latitudes, longitude 8.6. */
    const poll = (bbox: BBox | null, lats: Record<string, number>) => {
      const id = Object.keys(lats);
      const all = (v: number) => id.map(() => v);
      source.onPoll({
        kind: "data",
        body: {
          ...full,
          epoch: ++epoch,
          server_time: nowS,
          next_poll_s: 30,
          meta: {},
          upd: {
            id,
            cs: id,
            t: all(nowS - 5),
            lat: Object.values(lats),
            lon: all(8.6),
            alt: all(9000),
            gs: all(200),
            trk: all(90),
            vr: all(0),
            gnd: id.map(() => 0 as const),
            src: id.map(() => 0 as const),
            stale: id.map(() => 0 as const),
          },
        },
        bbox,
        sentS: nowS,
        receivedS: nowS,
      });
    };
    const frame = (s: number) => {
      nowS = start + s;
      render(app);
      w.pump();
    };
    poll([7, 46, 9, 48], { aaaaaa: 47 });
    // Just after a regular ranking, so that the next one is almost 5 s away.
    for (let i = 1; i <= 220; i++) frame(i / 10);
    expect(overhead.view!.empty).toMatch(/does not cover your location/);
    nowS = start + 22.05;
    poll(null, { aaaaaa: 47, bbbbbb: 50, cccccc: 50.1 });
    let shownAt = NaN;
    for (let i = 221; i <= 270; i++) {
      const { empty, candidates } = overhead.view!;
      if (candidates.length === 2 && !shownAt) shownAt = i / 10;
      if (!candidates.length) expect(empty, `${i}`).toBe("Loading aircraft…");
      frame(i / 10);
    }
    // They fade in within a second or so; the list does not wait for its 5 s.
    expect(shownAt).toBeLessThan(23.5);
    off();
  },
);
