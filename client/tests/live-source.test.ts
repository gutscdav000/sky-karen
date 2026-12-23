import { describe, expect, test } from "vitest";
import { toLatLon } from "../src/motion/geo.ts";
import { ApiClient } from "../src/api/client.ts";
import type { LiveResponse } from "../src/api/types.ts";
import { LiveSource } from "../src/data/live/source.ts";
import { MOCK_CYCLE, mockLiveFetch, presentAt } from "../src/data/live/mock.ts";
import fullJson from "../../contracts/fixtures/v1/live-full.json";
import deltaJson from "../../contracts/fixtures/v1/live-delta.json";
import staleJson from "../../contracts/fixtures/v1/live-stale.json";

const full = fullJson as LiveResponse;
const delta = deltaJson as LiveResponse;
const stale = staleJson as LiveResponse;
const never = new ApiClient("/api/v1", () =>
  Promise.reject(new Error("unused")),
);

function source(motion = {}, fixedPollS = false) {
  return new LiveSource({ label: "test", client: never, motion, fixedPollS });
}

function data(s: LiveSource, body: LiveResponse) {
  s.onPoll({
    kind: "data",
    body,
    sentS: body.server_time,
    receivedS: body.server_time,
  });
}

describe("LiveSource", () => {
  test("cannot seek or speed up; starts empty and connecting with the OpenSky credit", () => {
    const s = source();
    expect(s.capabilities).toEqual({ seek: false, speed: false });
    expect(s.flights()).toEqual([]);
    expect(s.feed()).toEqual({
      status: "connecting",
      attribution: ["OpenSky Network"],
      ready: false,
    });
  });

  test("renderDelayS is next_poll_s + margin, follows the server, and honours URL overrides", () => {
    const s = source();
    expect(s.renderDelayS()).toBe(35);
    data(s, { ...full, next_poll_s: 60 });
    expect(s.renderDelayS()).toBe(65);
    const fixed = source({ nextPollS: 30, marginS: 10 }, true);
    data(fixed, { ...full, next_poll_s: 60 });
    expect(fixed.renderDelayS()).toBe(40);
    const delayed = source({ delayS: 70 });
    data(delayed, full);
    expect(delayed.renderDelayS()).toBe(70);
  });

  test("rows become flights whose position comes from the motion model", () => {
    const s = source();
    data(s, full);
    const flights = s.flights();
    expect(flights.map((f) => f.icao24)).toEqual([
      "3c6444",
      "4ca1b2",
      "a1b2c3",
    ]);
    const [dlh, , ground] = flights;
    expect(dlh.callsign).toBe("DLH4AB");
    expect(dlh.meta).toEqual({ model: "A320", from: "EDDF", to: "LEMD" });
    expect(dlh.route).toBeNull();
    expect(dlh.plan).toBeUndefined();
    expect(ground.callsign).toBe("A1B2C3");
    // Draw time: the sample's own time; the aircraft is exactly at its report.
    const t = 1797432593 - s.renderDelayS() + s.renderDelayS();
    const at = dlh.position(t);
    expect(at.lat).toBeCloseTo(50.03412, 4);
    expect(at.lon).toBeCloseTo(8.56021, 4);
    expect(at.altitude).toBe(Math.round(10668 / 0.3048));
    // It moves west (track 271°) as time goes on.
    const later = dlh.position(t + 10);
    expect(later.lon).toBeLessThan(at.lon);
    expect(later.speed).toBeCloseTo((231.5 * 3600) / 1852, 0);
  });

  test("position moves on every frame, not in whole-second steps", () => {
    const s = source();
    data(s, full);
    const dlh = s.flights().find((f) => f.icao24 === "3c6444")!;
    const t = 1797432593;
    dlh.position(t); // the first drawn frame starts the fade-in
    // A 60 Hz renderer asks 1/60 s apart; each frame must advance.
    const a = dlh.position(t + 2);
    const b = dlh.position(t + 2 + 1 / 60);
    const c = dlh.position(t + 2 + 0.5);
    expect(b.lon).toBeLessThan(a.lon);
    expect(c.lon).toBeLessThan(b.lon);
    // Whole-second calls (the details card) in between do not freeze it.
    dlh.position(t + 2);
    expect(dlh.position(t + 2 + 0.25).lon).toBeLessThan(a.lon);
  });

  test("the selected aircraft carries its vertical trend, motion phase and chase damping", () => {
    const s = source();
    data(s, full);
    const [dlh, other] = s.flights();
    s.focus({ bbox: null, sel: dlh.icao24 });
    const t = 1797432593;
    dlh.position(t); // the first drawn frame starts the fade-in
    const a = dlh.position(t + 0.1);
    const b = dlh.position(t + 0.2);
    expect(b.lon).toBeLessThan(a.lon);
    // Other aircraft move every frame too, not in whole-second steps.
    other.position(t + 0.1);
    expect(other.position(t + 0.3)).not.toEqual(other.position(t + 0.1));
    // Live positions carry the vertical trend and the motion phase.
    expect(a.phase).toBe("predicted"); // one sample: dead reckoning
    expect(typeof a.verticalRate).toBe("number");
    // ...and the unit vector of their lat/lon, for the globe's axis swap.
    const [lat, lon] = toLatLon(a.unit!);
    expect(lat).toBeCloseTo(a.lat, 9);
    expect(lon).toBeCloseTo(a.lon, 9);
    // A kept position is a copy: later frames, which reuse the model's
    // buffers, do not change it.
    const kept = other.position(t + 0.1);
    const unit = [...kept.unit!];
    other.position(t + 0.5);
    expect([...kept.unit!]).toEqual(unit);
    expect(s.chaseDamping()).toEqual({
      chasePosS: 1,
      chaseAltS: 3,
      chaseHeadingS: 2,
    });
  });

  test("a delta keeps flight objects, removes rm, and adds new aircraft", () => {
    const s = source();
    data(s, full);
    const before = s.flights();
    data(s, delta);
    const after = s.flights();
    expect(after.map((f) => f.icao24).sort()).toEqual([
      "3c6444",
      "3c66b1",
      "a1b2c3",
    ]);
    expect(after.find((f) => f.icao24 === "3c6444")).toBe(before[0]);
    expect(after.find((f) => f.icao24 === "3c66b1")?.meta).toEqual({
      model: "A21N",
      from: "LEBL",
      to: "EDDF",
    });
  });

  test("status and failures reach feed(); listeners hear each change", () => {
    const s = source();
    let calls = 0;
    const stop = s.subscribe(() => calls++);
    data(s, full);
    data(s, stale);
    expect(s.feed().status).toBe("stale");
    s.onPoll({
      kind: "failure",
      result: { kind: "network", message: "offline" },
      retryInS: 4,
    });
    expect(s.feed()).toMatchObject({
      status: "error",
      attribution: ["OpenSky Network"],
    });
    expect(s.feed().message).toMatch(/offline.*4 s/);
    // A 304 after the failure restores the last server status.
    s.onPoll({ kind: "not-modified" });
    expect(s.feed()).toEqual({
      status: "stale",
      tier: "reduced",
      attribution: ["OpenSky Network"],
      ready: false,
    });
    expect(calls).toBe(4);
    stop();
  });

  test("the governor tier reaches feed() and survives a failure and a 304", () => {
    const s = source();
    expect(s.feed().tier).toBeUndefined();
    data(s, { ...full, tier: "reduced" });
    expect(s.feed()).toMatchObject({ status: "ok", tier: "reduced" });
    s.onPoll({
      kind: "failure",
      result: { kind: "network", message: "offline" },
      retryInS: 4,
    });
    expect(s.feed()).toMatchObject({ status: "error", tier: "reduced" });
    s.onPoll({ kind: "not-modified" });
    expect(s.feed()).toMatchObject({ status: "ok", tier: "reduced" });
    data(s, { ...delta, tier: "full" });
    expect(s.feed().tier).toBe("full");
  });

  test("a stale aircraft fades and then leaves the list", () => {
    const s = source();
    data(s, full);
    data(s, stale);
    const dlh = s.flights().find((f) => f.icao24 === "3c6444")!;
    // Stale row t = 1797432773; it fades from age 60 s and is dropped at 120 s.
    const t0 = 1797432773;
    dlh.position(t0 + 20); // first drawn frame: the fade-in starts here
    expect(dlh.position(t0 + 30).opacity).toBe(1);
    const fading = dlh.position(t0 + 90).opacity!;
    expect(fading).toBeGreaterThan(0);
    expect(fading).toBeLessThan(1);
    // Held in place: no dead reckoning.
    expect(dlh.position(t0 + 90).lon).toBeCloseTo(7.97813, 3);
    dlh.position(t0 + 130);
    expect(s.flights().some((f) => f.icao24 === "3c6444")).toBe(false);
  });
});

describe("mock-live", () => {
  test("serves the fixtures in a loop: full, then deltas with rm and meta, 304 within an epoch", async () => {
    let now = 1_800_000_000;
    const client = new ApiClient(
      "/api/v1",
      mockLiveFetch({ pollS: 10, now: () => now }),
    );
    const first = await client.live();
    expect(first.kind).toBe("data");
    if (first.kind !== "data") return;
    expect(first.body).toMatchObject({
      full: true,
      epoch: full.epoch,
      status: "ok",
      rm: [],
    });
    expect(first.body.upd.id).toEqual(presentAt(0));
    expect(first.body.upd.t[0]).toBe(now - 15);
    expect(
      await client.live({ since: first.body.epoch, etag: first.etag! }),
    ).toEqual({ kind: "not-modified" });

    now += 20;
    const second = await client.live({ since: first.body.epoch });
    if (second.kind !== "data") throw new Error(second.kind);
    expect(second.body.full).toBe(false);
    expect(second.body.epoch).toBe(full.epoch + 2);
    expect(Object.keys(second.body.meta)).toEqual(["3c66b1"]);
    // Aircraft fly on: 20 s at 231.5 m/s westwards.
    expect(second.body.upd.lon[0]).toBeLessThan(first.body.upd.lon[0]);

    now += 20;
    const third = await client.live({ since: second.body.epoch });
    if (third.kind !== "data") throw new Error(third.kind);
    expect(third.body.rm).toEqual(["4ca1b2"]);
    expect(MOCK_CYCLE).toBeGreaterThan(4);

    expect(await client.live({ t: 1 } as never)).toMatchObject({
      kind: "data",
    }); // unknown keys are not sent
    const bad = await mockLiveFetch()("/api/v1/live?time=1");
    expect(bad.status).toBe(400);
  });

  test("with a script function, the script changes only when told; positions still advance", async () => {
    let now = 1_800_000_000;
    let step = 0;
    const client = new ApiClient(
      "/api/v1",
      mockLiveFetch({ pollS: 10, now: () => now, script: () => step }),
    );
    const first = await client.live();
    if (first.kind !== "data") throw new Error(first.kind);
    expect(first.body.upd.id).toEqual(presentAt(0));

    // Ten poll intervals later the script still holds step 0.
    now += 100;
    const held = await client.live({ since: first.body.epoch });
    if (held.kind !== "data") throw new Error(held.kind);
    expect(held.body.full).toBe(false);
    expect(held.body.rm).toEqual([]);
    expect(held.body.status).toBe("ok");
    expect(held.body.upd.id).toEqual(presentAt(0));
    expect(held.body.upd.lon[0]).toBeLessThan(first.body.upd.lon[0]);

    // Within the same poll interval, a script change is a new epoch at once.
    step = 4;
    const moved = await client.live({
      since: held.body.epoch,
      etag: held.etag!,
    });
    if (moved.kind !== "data") throw new Error(moved.kind);
    expect(moved.body.epoch).toBe(held.body.epoch + 4);
    expect(moved.body.rm).toEqual(["4ca1b2"]);
    expect(Object.keys(moved.body.meta)).toEqual(["3c66b1"]);
    expect(moved.body.upd.id).toEqual(presentAt(4));

    // An epoch the mock never served gets a full snapshot.
    const unknown = await client.live({ since: moved.body.epoch - 1 });
    if (unknown.kind !== "data") throw new Error(unknown.kind);
    expect(unknown.body.full).toBe(true);
  });

  test("a LiveSource on the mock shows moving aircraft", async () => {
    let now = 1_800_000_000;
    const s = new LiveSource({
      label: "mock",
      client: new ApiClient("/api/v1", mockLiveFetch({ now: () => now })),
      timer: { set: () => 0, clear: () => {} },
      now: () => now,
    });
    const stop = s.subscribe(() => {});
    await new Promise((r) => setTimeout(r, 0));
    expect(s.flights().length).toBe(presentAt(0).length);
    const dlh = s.flights()[0];
    const t = now - s.renderDelayS();
    dlh.position(t - 2); // first drawn frame: the fade-in starts here
    const a = dlh.position(t);
    now += 5;
    const b = dlh.position(t + 5);
    expect(a.opacity).toBeGreaterThan(0);
    expect(b.lon).not.toBe(a.lon);
    stop();
  });
});

describe("LiveSource readiness (the loading overlay)", () => {
  /** `body` moved `s` seconds later: server time and position times. */
  function later(body: LiveResponse, s: number, status = body.status) {
    return {
      ...body,
      status,
      epoch: body.epoch + 1,
      server_time: body.server_time + s,
      upd: { ...body.upd, t: body.upd.t.map((t) => t + s) },
    } as LiveResponse;
  }

  /** Draws two frames at the response's draw time, as the renderer would. */
  function draw(s: LiveSource, body: LiveResponse) {
    const t = body.server_time - s.renderDelayS();
    for (const f of s.flights()) f.position(t);
    for (const f of s.flights()) f.position(t + 1);
  }

  test("ready only once an up-to-date aircraft is drawn", () => {
    const s = source();
    expect(s.feed().ready).toBe(false);
    data(s, full);
    expect(s.feed().ready).toBe(false);
    draw(s, full);
    expect(s.feed().ready).toBe(true);
  });

  test("an old snapshot after idle time is not ready; the fresh one after it is", () => {
    const s = source();
    let changes = 0;
    s.subscribe(() => changes++);
    // The server's first answer after ten idle minutes: old rows, stale.
    const old = {
      ...full,
      status: "stale",
      server_time: full.server_time + 600,
    };
    data(s, old as LiveResponse);
    draw(s, old as LiveResponse);
    expect(s.flights()).toEqual([]);
    expect(s.feed()).toMatchObject({ status: "stale", ready: false });
    // The catch-up request a moment later brings current positions.
    const fresh = { ...later(full, 602, "ok"), full: true };
    data(s, fresh);
    draw(s, fresh);
    expect(s.flights().length).toBe(full.upd.id.length);
    expect(s.feed()).toMatchObject({ status: "ok", ready: true });
    expect(changes).toBeGreaterThan(0);
  });

  test("a position read tells listeners after it returns, not during it", async () => {
    const s = source();
    let reading = false;
    const during: boolean[] = [];
    s.subscribe(() => during.push(reading));
    data(s, full);
    during.length = 0;
    reading = true;
    draw(s, full); // Becomes ready inside a position read.
    reading = false;
    expect(s.feed().ready).toBe(true);
    expect(during).toEqual([]);
    await Promise.resolve();
    expect(during).toEqual([false]);
    s.subscribe(() => {})();
  });

  test("current data with no aircraft in view is ready", () => {
    const s = source();
    const empty = {
      ...full,
      upd: Object.fromEntries(Object.keys(full.upd).map((k) => [k, []])),
      meta: {},
    } as unknown as LiveResponse;
    data(s, empty);
    expect(s.feed().ready).toBe(true);
    // The same with a stale status is not: the server is still waking.
    const t = source();
    data(t, { ...empty, status: "stale" });
    expect(t.feed().ready).toBe(false);
  });

  test("a failure before any aircraft keeps the overlay, with the error", () => {
    const s = source();
    s.onPoll({
      kind: "failure",
      result: { kind: "network", message: "offline" },
      retryInS: 4,
    });
    expect(s.feed()).toMatchObject({ status: "error", ready: false });
  });

  test("a view that leaves the requested box polls it at once; a short pan does not (B-2)", async () => {
    const urls: string[] = [];
    const timers = new Map<number, () => void>();
    let next = 0;
    const s = new LiveSource({
      label: "test",
      client: new ApiClient("/api/v1", async (url) => {
        urls.push(url);
        return new Response(JSON.stringify(full));
      }),
      now: () => 1000,
      timer: {
        set: (fn) => (timers.set(++next, fn), next),
        clear: (h) => void timers.delete(h as number),
      },
    });
    const off = s.subscribe(() => {});
    const settle = () => new Promise((r) => setTimeout(r, 0));
    await settle();
    expect(urls).toEqual(["/api/v1/live"]);
    // Fire the one pending timer: the debounced refresh or the regular poll.
    const fire = async () => {
      expect(timers.size).toBe(1);
      const [[h, fn]] = [...timers];
      timers.delete(h);
      fn();
      await settle();
    };
    s.focus({ bbox: [-10, 35, 30, 60], sel: null });
    await fire();
    expect(urls[1]).toBe("/api/v1/live?bbox=-18.00%2C30.00%2C38.00%2C65.00");
    const scheduled = [...timers.keys()];
    s.focus({ bbox: [-12, 36, 28, 61], sel: null }); // a short pan
    expect([...timers.keys()]).toEqual(scheduled); // still the regular poll
    s.focus({ bbox: [-80, 35, -70, 45], sel: null }); // flew to New York
    expect([...timers.keys()]).not.toEqual(scheduled);
    await fire();
    expect(urls[2]).toBe("/api/v1/live?bbox=-82.00%2C33.00%2C-68.00%2C47.00");
    off();
  });
});
