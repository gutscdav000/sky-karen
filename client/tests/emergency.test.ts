// F-22: emergency squawks 7700, 7600 and 7500: which aircraft count, when an
// event is new, that thinning never hides them, the sound, and what shows.
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { PerspectiveCamera } from "three";
import { render } from "svelte/server";
import { ApiClient } from "../src/api/client.ts";
import type { LiveResponse } from "../src/api/types.ts";
import { LiveSource } from "../src/data/live/source.ts";
import { EMERGENCIES, emergencyOf } from "../src/domain/emergency.ts";
import type { Flight } from "../src/domain/flight.ts";
import type { BBox } from "../src/domain/source.ts";
import {
  Chime,
  type ChimePorts,
} from "../src/features/emergency/chime.svelte.ts";
import {
  EmergencyMonitor,
  FORGET_S,
} from "../src/features/emergency/monitor.ts";
import EmergencyAlerts from "../src/features/emergency/EmergencyAlerts.svelte";
import EmergencyPanel from "../src/features/emergency/EmergencyPanel.svelte";
import FlightCard from "../src/features/flight-details/FlightCard.svelte";
import { NO_FILTERS } from "../src/features/flight-filter/filter.ts";
import { createFleet } from "../src/rendering/aircraft/fleet.ts";
import { GlobeJets } from "../src/rendering/aircraft/globe-jets.ts";
import { Thinning, rankOf } from "../src/rendering/aircraft/thinning.ts";
import { earthPoint } from "../src/rendering/camera/orbit.ts";
import { globeHeight } from "../src/rendering/height.ts";
import type { Scene } from "../src/rendering/scene.ts";
import fixtureJson from "../../contracts/fixtures/v1/live-emergency.json";

const fixture = fixtureJson as LiveResponse;
const T0 = fixture.server_time;

let Explorer: typeof import("../src/state/explorer.svelte.ts").Explorer;
let Emergencies: typeof import("../src/features/emergency/emergencies.svelte.ts").Emergencies;
beforeAll(async () => {
  globalThis.matchMedia ??= (() => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof matchMedia;
  ({ Explorer } = await import("../src/state/explorer.svelte.ts"));
  ({ Emergencies } =
    await import("../src/features/emergency/emergencies.svelte.ts"));
});

/** A live source on a clock the test moves, fed bodies by hand. */
function liveSource() {
  const clock = { nowS: T0 };
  const source = new LiveSource({
    label: "test",
    client: new ApiClient("/api/v1", () => Promise.reject(new Error("unused"))),
    now: () => clock.nowS,
    timer: { set: () => 0, clear: () => {} },
  });
  let epoch = fixture.epoch;
  return {
    clock,
    source,
    /** One poll at the clock's time, every position 8 s old; `edit` changes it. */
    poll(edit?: (body: LiveResponse) => void) {
      const body = structuredClone(fixture);
      body.epoch = epoch++;
      body.server_time = clock.nowS;
      body.upd.t = body.upd.t.map((_, i) =>
        Math.floor(clock.nowS - (body.upd.stale[i] ? 100 : 8)),
      );
      edit?.(body);
      source.onPoll({
        kind: "data",
        body,
        bbox: null,
        sentS: clock.nowS,
        receivedS: clock.nowS,
      });
    },
    /** Draws one frame at the clock's time. */
    draw() {
      source.fleetFrame(clock.nowS - source.renderDelayS());
    },
    codes: () =>
      Object.fromEntries(
        source
          .flights()
          .filter((f) => f.emergency)
          .map((f) => [f.icao24, f.emergency]),
      ),
  };
}
const ALL = { "3c6444": "7700", "400f01": "7500", "4ca1b2": "7600" };
/** Sets the squawk of one aircraft in a response. */
const squawk =
  (icao24: string, code: string | null) => (body: LiveResponse) => {
    body.upd.sq![body.upd.id.indexOf(icao24)] = code;
  };
/** Leaves only the aircraft that pass. */
const keep = (pass: (id: string) => boolean) => (body: LiveResponse) => {
  const ids = body.upd.id;
  for (const [name, column] of Object.entries(body.upd))
    Object.assign(body.upd, {
      [name]: (column as unknown[]).filter((_, i) => pass(ids[i])),
    });
  for (const id of Object.keys(body.meta)) if (!pass(id)) delete body.meta[id];
};

describe("which aircraft count", () => {
  test("only the three codes are emergencies", () => {
    expect(emergencyOf("7500")).toBe("7500");
    expect(emergencyOf("7600")).toBe("7600");
    expect(emergencyOf("7700")).toBe("7700");
    for (const code of ["1000", "7000", "7777", "0000", "", null, undefined])
      expect(emergencyOf(code)).toBeUndefined();
    expect(EMERGENCIES["7500"].name).toBe("Unlawful interference");
    expect(EMERGENCIES["7600"].name).toBe("Radio communication failure");
    expect(EMERGENCIES["7700"].name).toBe("General emergency");
  });

  test("the fixture: all three codes; not the normal, missing or stale one", () => {
    const live = liveSource();
    live.poll();
    expect(live.codes()).toEqual(ALL);
    const of = (id: string) =>
      live.source.flights().find((f) => f.icao24 === id)!;
    expect(of("3c66b1").squawk).toBe("1000");
    expect(of("a1b2c3").squawk).toBeUndefined();
    expect(of("4b1805").squawk).toBeUndefined();
  });

  test("a server without the column reports no code", () => {
    const live = liveSource();
    live.poll((body) => delete body.upd.sq);
    expect(live.source.flights()).toHaveLength(6);
    expect(live.codes()).toEqual({});
  });

  test("the highlight ends when the code clears, goes missing or turns stale", () => {
    const live = liveSource();
    live.poll();
    live.poll(squawk("3c6444", "1000"));
    expect(live.codes()).not.toHaveProperty("3c6444");
    live.poll(squawk("400f01", null));
    expect(live.codes()).toEqual({ "3c6444": "7700", "4ca1b2": "7600" });
    live.poll((body) => {
      body.upd.stale[body.upd.id.indexOf("4ca1b2")] = 1;
    });
    expect(live.codes()).toEqual({ "3c6444": "7700", "400f01": "7500" });
  });

  test("the highlight ends when reports stop, and a new report brings it back", async () => {
    const live = liveSource();
    live.poll();
    live.draw();
    // No answer from the server any more: no row ever says "stale".
    live.clock.nowS += live.source.renderDelayS() + 30;
    live.draw();
    expect(live.codes()).toEqual(ALL);
    const told = vi.fn();
    const off = live.source.subscribe(told);
    live.clock.nowS += 40;
    live.draw();
    expect(live.codes()).toEqual({});
    expect(live.source.flights().length).toBeGreaterThan(0); // still fading out
    await Promise.resolve();
    expect(told).toHaveBeenCalled();
    live.poll();
    live.draw();
    expect(live.codes()).toEqual(ALL);
    off();
  });
});

const flight = (
  icao24: string,
  squawk?: string,
  at = { lon: 8.6, lat: 50.1 },
): Flight => ({
  icao24,
  callsign: icao24.toUpperCase(),
  squawk,
  emergency: emergencyOf(squawk),
  position: () => ({ ...at, altitude: 30000, heading: 45 }),
});

describe("when an event is new", () => {
  const fresh = (m: EmergencyMonitor, nowS: number, ...flights: Flight[]) =>
    m.update(flights, nowS).fresh.map((e) => e.flight.icao24 + e.code);

  test("once per aircraft, however many polls repeat it", () => {
    const m = new EmergencyMonitor();
    expect(fresh(m, 0, flight("a", "7700"), flight("b", "1000"))).toEqual([
      "a7700",
    ]);
    for (const t of [30, 60, 90])
      expect(fresh(m, t, flight("a", "7700"))).toEqual([]);
    expect(fresh(m, 120, flight("a", "7700"), flight("b", "7600"))).toEqual([
      "b7600",
    ]);
  });

  test("a code change, and the same code again after a normal one, are new", () => {
    const m = new EmergencyMonitor();
    expect(fresh(m, 0, flight("a", "7600"))).toEqual(["a7600"]);
    expect(fresh(m, 30, flight("a", "7700"))).toEqual(["a7700"]);
    expect(fresh(m, 60, flight("a", "7600"))).toEqual(["a7600"]);
    expect(fresh(m, 90, flight("a", "1000"))).toEqual([]);
    expect(fresh(m, 120, flight("a", "7600"))).toEqual(["a7600"]);
  });

  test("a missing code, stale data or a panned-away aircraft end no event", () => {
    const m = new EmergencyMonitor();
    fresh(m, 0, flight("a", "7700"));
    m.dismiss("a");
    // Missing and stale codes both reach the monitor as no squawk.
    expect(m.update([flight("a")], 30).active).toEqual([]);
    expect(m.update([], 60).active).toEqual([]);
    const back = m.update([flight("a", "7700")], 90);
    expect(back.fresh).toEqual([]);
    expect(back.active).toMatchObject([{ code: "7700", dismissed: true }]);
  });

  test("after a long absence it is a new event, not while it goes on", () => {
    const m = new EmergencyMonitor();
    for (let t = 0; t <= 3 * FORGET_S; t += FORGET_S / 2)
      expect(fresh(m, t, flight("a", "7700"))).toHaveLength(t ? 0 : 1);
    m.update([], 3 * FORGET_S + 30);
    expect(fresh(m, 4 * FORGET_S + 1, flight("a", "7700"))).toEqual(["a7700"]);
  });

  test("dismissing hides the alert only; a code change alerts again", () => {
    const m = new EmergencyMonitor();
    m.update([flight("a", "7600"), flight("b", "7700")], 0);
    m.dismiss("a");
    m.dismiss("unknown");
    const state = (...flights: Flight[]) =>
      m
        .update(flights, 30)
        .active.map((e) => [e.flight.icao24, e.code, e.dismissed]);
    // The newest event first.
    expect(state(flight("a", "7600"), flight("b", "7700"))).toEqual([
      ["b", "7700", false],
      ["a", "7600", true],
    ]);
    expect(state(flight("a", "7700"), flight("b", "7700"))).toEqual([
      ["a", "7700", false],
      ["b", "7700", false],
    ]);
  });
});

/** The address with the worst rank of many: thinning hides it first. */
const WORST = Array.from({ length: 5000 }, (_, i) =>
  (0x500000 + i).toString(16),
).reduce((a, b) => (rankOf(a) > rankOf(b) ? a : b));

describe("thinning", () => {
  test("never hides an emergency aircraft, and still hides the others", () => {
    const list = Array.from({ length: 1000 }, (_, i) => flight(`x${i}`));
    const thin = new Thinning<Flight>();
    thin.tiles(1000, new Float64Array(2000).fill(1), 40, 10, () => 0);
    for (const code of ["7500", "7600", "7700"])
      expect(thin.keep(7, flight(WORST, code))).toBe(true);
    for (const code of ["1000", undefined])
      expect(thin.keep(7, flight(WORST, code))).toBe(false);
    expect(list.some((f, i) => thin.keep(i, f))).toBe(false);
  });

  test("the globe draws and marks it at every zoom, in dense traffic", () => {
    const crowd = Array.from({ length: 3000 }, (_, i) =>
      flight((0x600000 + i).toString(16), "1000"),
    );
    for (const range of [6, 4, 3, 2, 1.5, 1.2, 1.15]) {
      const c = new PerspectiveCamera(42, 1280 / 800, 0.001, 100);
      c.position.copy(earthPoint([8.6, 50.1]).multiplyScalar(range));
      c.lookAt(0, 0, 0);
      c.updateMatrixWorld();
      const draw = (squawk: string) => {
        const list = [...crowd, flight(WORST, squawk)];
        const jets = new GlobeJets();
        const fleet = createFleet(list.length);
        jets.convert(list, undefined, 0, globeHeight);
        const n = jets.place(fleet, c, 800);
        const alerts = fleet.mesh.geometry.getAttribute("instanceAlert").array;
        const drawn = Array.from({ length: n }, (_, i) => ({
          id: jets.picked(i)!.icao24,
          alert: alerts[i],
        }));
        fleet.dispose();
        return drawn;
      };
      const drawn = draw("7700");
      expect(drawn, `range ${range}`).toContainEqual({ id: WORST, alert: 1 });
      expect(drawn.filter((d) => d.alert)).toHaveLength(1);
      expect(draw("1000").some((d) => d.alert)).toBe(false);
      if (range >= 1.5) {
        expect(draw("1000").some((d) => d.id === WORST)).toBe(false);
      }
    }
  });
});

/** An AudioContext double. `allowed`: whether the browser lets it start. */
function audio(allowed: boolean) {
  const tones: number[] = [];
  const gains: { value: number }[] = [];
  const port = { allowed, tones, gains, contexts: 0 };
  const node = () => ({ connect: (to: unknown) => to, disconnect() {} });
  const param = () => ({
    value: 0,
    setValueAtTime() {},
    linearRampToValueAtTime() {},
    exponentialRampToValueAtTime() {},
  });
  class Context {
    state = "suspended";
    currentTime = 1;
    destination = node();
    constructor() {
      port.contexts++;
    }
    resume() {
      if (!port.allowed) return new Promise<void>(() => {}); // as Chrome does
      this.state = "running";
      return Promise.resolve();
    }
    createGain() {
      const gain = param();
      gains.push(gain);
      return { ...node(), gain };
    }
    createOscillator() {
      return {
        ...node(),
        type: "sine",
        frequency: param(),
        start: (at: number) => void tones.push(at),
        stop() {},
      };
    }
  }
  const stored = new Map<string, string>();
  const ports: ChimePorts = {
    context: () => new Context() as unknown as AudioContext,
    storage: {
      getItem: (k) => stored.get(k) ?? null,
      setItem: (k, v) => void stored.set(k, v),
    },
    waitMs: 1,
  };
  return { port, ports };
}

describe("the sound", () => {
  test("is on by default and sounds each event once, one after another", async () => {
    const { port, ports } = audio(true);
    const chime = new Chime(ports);
    expect(chime.muted).toBe(false);
    await chime.play(1);
    const one = port.tones.length;
    expect(one).toBeGreaterThan(0);
    await chime.play(2);
    expect(port.tones).toHaveLength(3 * one);
    expect([...port.tones].sort((a, b) => a - b)).toEqual(port.tones);
    expect(new Set(port.tones).size).toBe(3 * one);
    await chime.play(0);
    expect(port.tones).toHaveLength(3 * one);
    expect(port.contexts).toBe(1);
  });

  test("mute is silent and remembered", async () => {
    const { port, ports } = audio(true);
    const chime = new Chime(ports);
    chime.setMuted(true);
    await chime.play(1);
    expect(port.tones).toEqual([]);
    const next = new Chime(ports);
    expect(next.muted).toBe(true);
    next.setMuted(false);
    await next.play(1);
    expect(port.tones.length).toBeGreaterThan(0);
    // Muting stops what already plays.
    next.setMuted(true);
    expect(port.gains[0].value).toBe(0);
    expect(new Chime(ports).muted).toBe(true);
  });

  test("blocked autoplay: no sound and no late one; a gesture allows the next", async () => {
    const { port, ports } = audio(false);
    const chime = new Chime(ports);
    const target = new EventTarget();
    const off = chime.arm(target);
    await chime.play(1);
    expect(port.tones).toEqual([]);
    expect(chime.blocked).toBe(true);
    port.allowed = true;
    target.dispatchEvent(new Event("pointerup"));
    await vi.waitFor(() => expect(chime.blocked).toBe(false));
    expect(port.tones).toEqual([]);
    await chime.play(1);
    expect(port.tones.length).toBeGreaterThan(0);
    off();
  });

  test("a browser without audio or storage never throws", async () => {
    for (const ports of [
      {},
      {
        context: () => {
          throw new Error("no audio");
        },
        storage: {
          getItem: () => {
            throw new Error("blocked");
          },
          setItem: () => {
            throw new Error("blocked");
          },
        },
      },
    ]) {
      const chime = new Chime(ports);
      expect(chime.muted).toBe(false);
      await chime.play(1);
      chime.setMuted(true);
      expect(chime.muted).toBe(true);
    }
  });
});

describe("in the app", () => {
  function setup() {
    const live = liveSource();
    const app = new Explorer(live.source);
    const { port, ports } = audio(true);
    const chime = new Chime(ports);
    const play = vi.spyOn(chime, "play");
    const emergencies = new Emergencies(app, chime);
    app.connect();
    emergencies.connect();
    const events = () =>
      play.mock.calls.reduce((n, [count]) => n + (count ?? 0), 0);
    return { ...live, app, chime, emergencies, events, port };
  }
  const list = (es: readonly { flight: Flight }[]) =>
    es.map((e) => e.flight.icao24).sort();

  test("one alert and one sound per event across polls; dismissal keeps the highlight", () => {
    const { poll, clock, emergencies, events, codes, app } = setup();
    poll();
    expect(list(emergencies.alerts)).toEqual(Object.keys(ALL).sort());
    expect(events()).toBe(3);
    for (let i = 0; i < 4; i++) {
      clock.nowS += 30;
      poll();
    }
    expect(events()).toBe(3);
    emergencies.dismiss("3c6444");
    expect(list(emergencies.alerts)).toEqual(["400f01", "4ca1b2"]);
    expect(list(emergencies.active)).toEqual(Object.keys(ALL).sort());
    expect(codes()).toEqual(ALL);
    clock.nowS += 30;
    poll();
    expect(list(emergencies.alerts)).toEqual(["400f01", "4ca1b2"]);
    emergencies.dismissAll();
    expect(emergencies.alerts).toEqual([]);
    expect(emergencies.active).toHaveLength(3);
    // A code change alerts again.
    poll(squawk("3c6444", "7600"));
    expect(list(emergencies.alerts)).toEqual(["3c6444"]);
    expect(events()).toBe(4);
    // Cleared: no alert and no list entry.
    poll(squawk("3c6444", "1000"));
    expect(emergencies.alerts).toEqual([]);
    expect(list(emergencies.active)).toEqual(["400f01", "4ca1b2"]);
    expect(app.flights).toHaveLength(6);
  });

  test("an aircraft that leaves and returns is the same event", () => {
    const { poll, clock, emergencies, events } = setup();
    poll();
    emergencies.dismissAll();
    clock.nowS += 30;
    poll(keep((id) => id !== "3c6444"));
    expect(list(emergencies.active)).toEqual(["400f01", "4ca1b2"]);
    clock.nowS += 30;
    poll();
    expect(emergencies.active).toHaveLength(3);
    expect(emergencies.alerts).toEqual([]);
    expect(events()).toBe(3);
  });

  test("muted, the visual alert still shows", () => {
    const { poll, chime, emergencies, port } = setup();
    chime.setMuted(true);
    poll();
    expect(emergencies.alerts).toHaveLength(3);
    expect(port.tones).toEqual([]);
  });

  test("clicking selects the aircraft, also one that a filter hides", () => {
    const { poll, app, emergencies } = setup();
    poll();
    emergencies.select("400f01");
    expect(app.selected?.icao24).toBe("400f01");
    app.setFilters({ ...NO_FILTERS, callsign: ["DLH"] });
    // A filter hides aircraft, never the alert or the list.
    expect(emergencies.active).toHaveLength(3);
    emergencies.select("3c6444");
    expect(app.filters.callsign).toEqual(["DLH"]);
    emergencies.select("4ca1b2");
    expect(app.filters).toBe(NO_FILTERS);
    expect(app.selected?.icao24).toBe("4ca1b2");
    emergencies.select("ffffff"); // gone
    expect(app.selected?.icao24).toBe("4ca1b2");
  });

  test("the alert, the list and the card name the code as reported, not confirmed", () => {
    const { poll, app, emergencies } = setup();
    const panel = () =>
      render(EmergencyPanel, { props: { app, emergencies } }).body;
    poll((body) => delete body.upd.sq);
    emergencies.toggle();
    expect(panel()).toContain("No loaded aircraft reports");
    poll();
    const alerts = render(EmergencyAlerts, { props: { app, emergencies } });
    for (const html of [alerts.body, panel()]) {
      for (const [code, { name }] of Object.entries(EMERGENCIES)) {
        expect(html).toContain(code);
        expect(html).toContain(name);
      }
      expect(html).toMatch(/not (a )?confirmed/i);
    }
    expect(alerts.body).toContain('aria-live="assertive"');
    const card = (id: string) => {
      app.select(app.flights.find((f) => f.icao24 === id));
      return render(FlightCard, { props: { app } }).body;
    };
    const urgent = card("3c6444");
    expect(urgent).toContain("7700");
    expect(urgent).toContain(EMERGENCIES["7700"].explanation);
    expect(urgent).toMatch(/not a confirmed/i);
    const normal = card("3c66b1");
    expect(normal).toContain("1000");
    expect(normal).not.toMatch(/confirmed/i);
  });

  test("phones show one alert at a time and count the rest", () => {
    const { poll, app, emergencies } = setup();
    poll();
    const count = () =>
      render(EmergencyAlerts, {
        props: { app, emergencies },
      }).body.match(/data-icao24/g)?.length;
    expect(count()).toBe(3);
    app.compact = true;
    expect(count()).toBe(1);
    expect(
      render(EmergencyAlerts, { props: { app, emergencies } }).body,
    ).toContain("2 more");
  });
});

describe("the alerts of the first load", () => {
  // Aircraft that already report a code when the page loads: their alerts
  // hide on their own, like a dismissal. Later events stay until dismissed.
  afterEach(() => void vi.useRealTimers());
  function setup() {
    vi.useFakeTimers();
    const live = liveSource();
    const app = new Explorer(live.source);
    const chime = new Chime(audio(true).ports);
    const play = vi.spyOn(chime, "play");
    const emergencies = new Emergencies(app, chime);
    app.connect();
    const disconnect = emergencies.connect();
    const events = () =>
      play.mock.calls.reduce((n, [count]) => n + (count ?? 0), 0);
    const toggle = () =>
      render(EmergencyPanel, { props: { app, emergencies } }).body;
    return { ...live, app, emergencies, events, toggle, disconnect };
  }
  const ids = (es: readonly { flight: Flight }[]) =>
    es.map((e) => e.flight.icao24).sort();

  test("hide after 4 s, not before; the highlight and the list stay", () => {
    const { poll, clock, emergencies, events, codes, toggle } = setup();
    poll();
    expect(ids(emergencies.alerts)).toEqual(Object.keys(ALL).sort());
    expect(events()).toBe(3);
    vi.advanceTimersByTime(3_999);
    expect(emergencies.alerts).toHaveLength(3);
    vi.advanceTimersByTime(1);
    expect(emergencies.alerts).toEqual([]);
    expect(ids(emergencies.active)).toEqual(Object.keys(ALL).sort());
    expect(codes()).toEqual(ALL);
    expect(toggle()).toContain('aria-label="Emergency codes: 3 aircraft"');
    // Later polls of the same events bring no alert and no sound back.
    for (let i = 0; i < 3; i++) {
      clock.nowS += 30;
      poll();
    }
    expect(emergencies.alerts).toEqual([]);
    expect(events()).toBe(3);
  });

  test("a click before 4 s selects the aircraft; the list has all of them after", () => {
    const { poll, app, emergencies, toggle } = setup();
    poll();
    vi.advanceTimersByTime(2_000);
    emergencies.select("400f01");
    expect(app.selected?.icao24).toBe("400f01");
    vi.advanceTimersByTime(2_000);
    expect(emergencies.alerts).toEqual([]);
    expect(app.selected?.icao24).toBe("400f01");
    emergencies.toggle();
    const panel = toggle();
    for (const id of Object.keys(ALL))
      expect(panel).toContain(`data-icao24="${id}"`);
  });

  test("a later new event alerts, sounds and stays until dismissed", () => {
    const { poll, clock, emergencies, events } = setup();
    poll();
    vi.advanceTimersByTime(4_000);
    clock.nowS += 30;
    poll(squawk("3c66b1", "7700"));
    expect(ids(emergencies.alerts)).toEqual(["3c66b1"]);
    expect(events()).toBe(4);
    vi.advanceTimersByTime(600_000);
    clock.nowS += 30;
    poll(squawk("3c66b1", "7700"));
    expect(ids(emergencies.alerts)).toEqual(["3c66b1"]);
    expect(events()).toBe(4);
    emergencies.dismiss("3c66b1");
    expect(emergencies.alerts).toEqual([]);
  });

  test("an event that starts in the first 4 s stays, also a code change", () => {
    const { poll, clock, emergencies, events } = setup();
    poll();
    vi.advanceTimersByTime(1_000);
    clock.nowS += 2;
    poll((body) => {
      squawk("3c6444", "7600")(body);
      squawk("3c66b1", "7500")(body);
    });
    expect(events()).toBe(5);
    vi.advanceTimersByTime(3_000);
    expect(ids(emergencies.alerts)).toEqual(["3c6444", "3c66b1"]);
  });

  test("the first load is the first data: before it, or without codes, nothing hides", () => {
    const { poll, clock, emergencies } = setup();
    // connect() read the source before any data came: that is no first load.
    vi.advanceTimersByTime(10_000);
    poll((body) => {
      for (const id of Object.keys(ALL)) squawk(id, "1000")(body);
    });
    expect(emergencies.active).toEqual([]);
    vi.advanceTimersByTime(4_000);
    clock.nowS += 30;
    poll();
    vi.advanceTimersByTime(60_000);
    expect(ids(emergencies.alerts)).toEqual(Object.keys(ALL).sort());
  });

  test("a dismissal in the first 4 s stays; disconnect stops the timer", () => {
    const { poll, emergencies, disconnect } = setup();
    poll();
    emergencies.dismiss("3c6444");
    expect(ids(emergencies.alerts)).toEqual(["400f01", "4ca1b2"]);
    disconnect();
    vi.advanceTimersByTime(4_000);
    expect(ids(emergencies.alerts)).toEqual(["400f01", "4ca1b2"]);
  });
});

/** A scripted session on a fake clock; returns every request it sent. */
async function session(feature: boolean) {
  let nowS = T0;
  const sent: { url: string; at: number }[] = [];
  const pending = new Map<number, { at: number; fn: () => void }>();
  let next = 0;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => nowS * 1000);
  const source = new LiveSource({
    label: "test",
    client: new ApiClient("/api/v1", async (url) => {
      sent.push({ url: String(url), at: nowS });
      if (!String(url).includes("/live"))
        return new Response("{}", { status: 404 });
      const body = structuredClone(fixture);
      body.epoch += Math.round(nowS - T0);
      body.full = !String(url).includes("since=");
      body.server_time = nowS;
      body.upd.t = body.upd.t.map((_, i) =>
        Math.floor(nowS - (body.upd.stale[i] ? 100 : 8)),
      );
      // The codes come, change and go; without the feature nothing reads them.
      if (nowS > T0 + 60) squawk("3c6444", "7600")(body);
      if (nowS > T0 + 90) squawk("4ca1b2", "1000")(body);
      return new Response(JSON.stringify(body), { status: 200 });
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
  const box: BBox = [5, 47, 12, 53];
  app.scene = {
    viewBox: () => box,
    orbit: { frame() {} },
  } as unknown as Scene;
  const emergencies = new Emergencies(app, new Chime(audio(true).ports));
  const offs = [app.connect()];
  if (feature) offs.push(emergencies.connect());
  const settle = () => new Promise((r) => setTimeout(r, 0));
  let seen = 0;
  async function frames(seconds: number) {
    for (let i = 0; i < seconds * 4; i++) {
      nowS += 0.25;
      const t = app.tick(0.25);
      for (const f of app.shownFlights) f.position(t);
      seen = Math.max(seen, emergencies.alerts.length);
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
  await settle();
  await frames(40);
  if (feature) {
    emergencies.toggle();
    emergencies.dismiss("400f01");
    emergencies.chime.setMuted(true);
  }
  await frames(40);
  // The same as picking the aircraft in the search.
  if (feature) emergencies.select("400f01");
  else app.select(app.flights.find((f) => f.icao24 === "400f01"));
  await frames(60);
  for (const off of offs) off();
  clock.mockRestore();
  return { sent, seen };
}

test("the feature adds, drops and moves no request", async () => {
  const without = await session(false);
  const withIt = await session(true);
  expect(without.seen).toBe(0);
  expect(withIt.seen).toBe(3);
  const polls = without.sent.filter((s) => s.url.includes("/live"));
  expect(polls.length).toBeGreaterThan(4);
  expect(polls.some((s) => s.url.includes("sel=400f01"))).toBe(true);
  expect(withIt.sent).toEqual(without.sent);
}, 30_000);
