// F-21: following aircraft over a scripted session on a fake clock: the
// notifications, the list, the storage and every request.
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { render } from "svelte/server";
import { ApiClient } from "../src/api/client.ts";
import type { LiveResponse } from "../src/api/types.ts";
import { LiveSource } from "../src/data/live/source.ts";
import FollowAlerts from "../src/features/follow/FollowAlerts.svelte";
import FollowPanel from "../src/features/follow/FollowPanel.svelte";
import FlightCard from "../src/features/flight-details/FlightCard.svelte";
import fullJson from "../../contracts/fixtures/v1/live-full.json";

const full = fullJson as LiveResponse;
const T0 = full.server_time;
const [DLH, RYR, PARKED] = full.upd.id;
const AWAY = "abc123";

let Explorer: typeof import("../src/state/explorer.svelte.ts").Explorer;
let Follows: typeof import("../src/features/follow/follows.svelte.ts").Follows;
beforeAll(async () => {
  globalThis.matchMedia ??= (() => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof matchMedia;
  ({ Explorer } = await import("../src/state/explorer.svelte.ts"));
  ({ Follows } = await import("../src/features/follow/follows.svelte.ts"));
});
afterEach(() => vi.restoreAllMocks());

const settle = () => new Promise((r) => setTimeout(r, 0));

interface Plane {
  id: string;
  gnd: boolean;
  /** In the box of the /live request. */
  inView: boolean;
  /** In the server's data at all. */
  known: boolean;
}

function memory() {
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
  };
}

/** A page with a server behind it; `storage` outlives a page. */
function page(storage = memory(), planes = fleet()) {
  const clock = { nowS: T0 };
  const sent: { url: string; at: number }[] = [];
  const pending = new Map<number, { at: number; fn: () => void }>();
  const server = {
    epoch: 100,
    fail: undefined as undefined | (() => Response),
  };
  let next = 0;
  vi.spyOn(Date, "now").mockImplementation(() => clock.nowS * 1000);
  const columns = (list: Plane[]): LiveResponse["upd"] => ({
    id: list.map((p) => p.id),
    cs: list.map((p) => "CS" + p.id.slice(0, 3).toUpperCase()),
    t: list.map(() => Math.floor(clock.nowS) - 8),
    lat: list.map(() => 50.0333),
    lon: list.map(() => 8.5706),
    alt: list.map((p) => (p.gnd ? null : 900)),
    gs: list.map((p) => (p.gnd ? 5 : 75)),
    trk: list.map(() => 90),
    vr: list.map(() => 0),
    gnd: list.map((p) => (p.gnd ? 1 : 0)),
    src: list.map(() => 0 as const),
    sq: list.map(() => null),
    stale: list.map(() => 0 as const),
  });
  const timer = {
    set: (fn: () => void, ms: number) => {
      pending.set(++next, { at: clock.nowS + ms / 1000, fn });
      return next;
    },
    clear: (h: unknown) => void pending.delete(h as number),
  };
  const source = new LiveSource({
    label: "test",
    client: new ApiClient("/api/v1", async (url) => {
      sent.push({ url, at: clock.nowS - T0 });
      const u = new URL(url, "http://x");
      let list = planes.filter((p) => p.known);
      if (u.pathname.endsWith("/followed")) {
        if (server.fail) return server.fail();
        const ids = u.searchParams.get("ids")!;
        if (!ids) return new Response(null, { status: 204 });
        list = list.filter((p) => ids.split(",").includes(p.id));
      } else if (u.pathname.endsWith("/live"))
        list = list.filter((p) => p.inView);
      else return new Response("{}", { status: 404 });
      return new Response(
        JSON.stringify({
          ...full,
          // Only the server's own polls make epochs; here, each /live request.
          epoch: u.pathname.endsWith("/live") ? ++server.epoch : server.epoch,
          full: true,
          server_time: clock.nowS,
          next_poll_s: u.pathname.endsWith("/followed") ? 300 : 30,
          upd: columns(list),
          meta: {},
          rm: [],
        } satisfies LiveResponse),
      );
    }),
    now: () => clock.nowS,
    timer,
  });
  const app = new Explorer(source);
  const follows = new Follows(app, { storage, timer, now: () => clock.nowS });
  const stop = [app.connect(), follows.connect()];
  return {
    app,
    clock,
    follows,
    planes,
    sent,
    server,
    source,
    storage,
    plane: (id: string) => planes.find((p) => p.id === id)!,
    followed: () => sent.filter((r) => r.url.includes("/followed")),
    live: () => sent.filter((r) => r.url.includes("/live")),
    /** Runs the clock on; every due timer fires in order. */
    async run(seconds: number) {
      await settle();
      const end = clock.nowS + seconds;
      for (;;) {
        const due = [...pending]
          .filter(([, p]) => p.at <= end)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        pending.delete(due[0]);
        clock.nowS = Math.max(clock.nowS, due[1].at);
        due[1].fn();
        await settle();
      }
      clock.nowS = end;
    },
    close: () => stop.forEach((f) => f()),
  };
}

const fleet = (): Plane[] => [
  { id: DLH, gnd: false, inView: true, known: true },
  { id: RYR, gnd: false, inView: true, known: true },
  { id: PARKED, gnd: true, inView: true, known: true },
  { id: AWAY, gnd: false, inView: false, known: true },
];

describe("notifications", () => {
  test("following a flight and waiting for it to land raises one", async () => {
    const p = page();
    await p.run(1);
    p.follows.toggle(DLH, "DLH4AB");
    await p.run(60);
    expect(p.follows.alerts).toEqual([]);
    p.plane(DLH).gnd = true;
    p.plane(RYR).gnd = true; // lands too, but nobody follows it
    await p.run(600);
    expect(p.follows.alerts).toHaveLength(1);
    expect(p.follows.alerts[0]).toMatchObject({
      kind: "landing",
      icao24: DLH,
      airport: { code: "FRA" },
    });
    // Dismissed for good; the takeoff is a new event.
    p.follows.dismiss(p.follows.alerts[0].id);
    await p.run(300);
    expect(p.follows.alerts).toEqual([]);
    p.plane(DLH).gnd = false;
    await p.run(120);
    expect(p.follows.alerts.map((a) => a.kind)).toEqual(["takeoff"]);
    p.close();
  });

  test("a click selects the aircraft while it is in the feed", async () => {
    const p = page();
    await p.run(1);
    p.follows.toggle(RYR, "RYR12KP");
    p.app.select(p.app.flights.find((f) => f.icao24 === DLH));
    p.plane(RYR).gnd = true;
    await p.run(120);
    p.follows.select(RYR);
    expect(p.app.selected?.icao24).toBe(RYR);
    p.close();
  });

  test("a server restart raises none", async () => {
    const p = page();
    await p.run(1);
    p.follows.toggle(DLH, "DLH4AB");
    await p.run(60);
    p.server.epoch = 1;
    p.plane(DLH).gnd = true;
    await p.run(300);
    expect(p.follows.alerts).toEqual([]);
    p.close();
  });

  test("an aircraft that leaves and comes back raises none by that alone", async () => {
    const p = page();
    await p.run(1);
    p.follows.toggle(DLH, "DLH4AB");
    await p.run(60);
    p.plane(DLH).known = false;
    await p.run(1200);
    expect(p.follows.alerts).toEqual([]);
    expect(p.follows.rows[0]).toMatchObject({
      icao24: DLH,
      state: "unavailable",
    });
    p.plane(DLH).known = true;
    p.plane(DLH).gnd = true;
    await p.run(300);
    expect(p.follows.alerts).toEqual([]);
    p.close();
  });
});

describe("the list", () => {
  test("holds five; the sixth is refused", async () => {
    const p = page();
    for (let i = 0; i < 5; i++)
      expect(p.follows.toggle("00000" + i, "X" + i)).toBe(true);
    expect(p.follows.full).toBe(true);
    expect(p.follows.toggle("000009", "X9")).toBe(false);
    expect(p.follows.rows).toHaveLength(5);
    p.follows.toggle("000002", "X2");
    expect(p.follows.has("000002")).toBe(false);
    expect(p.follows.full).toBe(false);
    p.close();
  });

  test("comes back in the next visit, with no event for what happened between", async () => {
    const first = page();
    await first.run(1);
    first.follows.toggle(DLH, "DLH4AB");
    await first.run(60);
    first.close();
    const planes = fleet();
    planes[0].gnd = true;
    const second = page(first.storage, planes);
    expect(second.follows.has(DLH)).toBe(true);
    await second.run(300);
    expect(second.follows.alerts).toEqual([]);
    expect(second.follows.rows[0].state).toBe("live");
    second.close();
  });
});

describe("requests", () => {
  test("the live requests are the same with and without followed aircraft", async () => {
    const session = async (follow: string[]) => {
      const p = page();
      await p.run(1);
      for (const id of follow) p.follows.toggle(id, id);
      await p.run(3600);
      p.close();
      return p;
    };
    const none = await session([]);
    const inView = await session([DLH, RYR]);
    const away = await session([DLH, AWAY]);
    expect(none.followed()).toEqual([]);
    expect(inView.sent).toEqual(none.sent);
    expect(away.live()).toEqual(none.live());
  });

  test("an aircraft out of view is refreshed about every five minutes", async () => {
    const p = page();
    await p.run(1);
    p.follows.toggle(AWAY, "AWAY");
    p.follows.toggle(DLH, "DLH4AB");
    await p.run(3600);
    const at = p.followed();
    expect(at.length).toBeGreaterThanOrEqual(12);
    expect(at.length).toBeLessThanOrEqual(13);
    expect(new Set(at.map((r) => r.url))).toEqual(
      new Set([`/api/v1/followed?ids=${AWAY}`]),
    );
    for (let i = 1; i < at.length; i++)
      expect(at[i].at - at[i - 1].at).toBeGreaterThanOrEqual(300);
    expect(p.follows.rows.find((r) => r.icao24 === AWAY)?.state).toBe("away");
    // Out of view, its landing is noticed too, at that pace.
    p.plane(AWAY).gnd = true;
    await p.run(900);
    expect(p.follows.alerts.map((a) => a.icao24)).toEqual([AWAY]);
    p.close();
  });

  test("a hidden page asks for nothing and gives its lease back", async () => {
    const p = page();
    await p.run(1);
    p.follows.toggle(AWAY, "AWAY");
    await p.run(10);
    p.source.pause();
    p.follows.pause();
    await p.run(1);
    const sent = p.sent.length;
    expect(p.sent[sent - 1].url).toBe("/api/v1/followed?ids=");
    await p.run(3600);
    expect(p.sent).toHaveLength(sent);
    // Back: one request at once, and no event for the hour away.
    p.plane(AWAY).gnd = true;
    p.source.resume();
    p.follows.resume();
    await p.run(30);
    expect(p.followed().at(-1)!.url).toBe(`/api/v1/followed?ids=${AWAY}`);
    expect(p.follows.alerts).toEqual([]);
    p.close();
  });

  test("failures back off and honour Retry-After", async () => {
    const p = page();
    p.server.fail = () => new Response("", { status: 500 });
    await p.run(1);
    p.follows.toggle(AWAY, "AWAY");
    await p.run(3600);
    const gaps = p
      .followed()
      .map((r) => r.at)
      .map((t, i, all) => (i ? t - all[i - 1] : 0))
      .slice(1);
    expect(gaps.slice(0, 3)).toEqual([60, 120, 240]);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(900);
    p.server.fail = () =>
      new Response(
        JSON.stringify({
          error: {
            code: "budget_exhausted",
            message: "spent",
            retry_after_s: 1800,
          },
        }),
        { status: 503, headers: { "Retry-After": "1800" } },
      );
    await p.run(900);
    const n = p.followed().length;
    await p.run(890);
    expect(p.followed()).toHaveLength(n);
    p.close();
  });
});

describe("what shows", () => {
  test("the card follows and unfollows; the panel and the notification name the aircraft", async () => {
    const p = page();
    await p.run(1);
    p.app.select(p.app.flights.find((f) => f.icao24 === DLH));
    const card = () =>
      render(FlightCard, { props: { app: p.app, follows: p.follows } }).body;
    expect(card()).toMatch(/id="follow"[^>]*aria-pressed="false"/);
    p.follows.toggle(DLH, "DLH4AB");
    p.follows.toggle("000001", "GONE1");
    expect(card()).toMatch(/id="follow"[^>]*aria-pressed="true"/);
    await p.run(60);
    p.plane(DLH).gnd = true;
    await p.run(120);
    p.follows.open = true;
    const props = { app: p.app, follows: p.follows };
    const panel = render(FollowPanel, { props }).body;
    expect(panel).toContain("GONE1");
    expect(panel).toContain("Unavailable");
    expect(panel).toContain("2 of 5");
    const alerts = render(FollowAlerts, { props }).body;
    expect(alerts).toMatch(/landed at FRA/);
    expect(alerts).toContain('aria-live="polite"');
    p.close();
  });
});
