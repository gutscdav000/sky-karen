import { expect, test } from "vitest";
import { ApiClient } from "../src/api/client.ts";
import { BenchFeed } from "../src/bench/feed.ts";
import { SyntheticFleet } from "../src/bench/fleet.ts";
import { benchOptions, benchWanted } from "../src/bench/index.ts";
// @ts-expect-error: a plain script, without types
import { frameTimeRegressions } from "./e2e/bench-verdict.mjs";

test("the same seed gives the same fleet, whatever was asked before", () => {
  const a = new SyntheticFleet(3);
  const b = new SyntheticFleet(3);
  b.report(5, 400); // b's aircraft 5 has moved on; a's starts fresh
  expect(a.report(5, 400)).toEqual(b.report(5, 400));
  expect(a.report(5, 30)).toEqual(new SyntheticFleet(3).report(5, 30));
  expect(new SyntheticFleet(4).report(5, 30)).not.toEqual(a.report(5, 30));
  expect(a.id(0)).toBe("b00000");
});

test("aircraft move about their ground speed each second", () => {
  const fleet = new SyntheticFleet(1);
  for (let i = 0; i < 50; i++) {
    const r0 = fleet.report(i, 100);
    const r1 = fleet.report(i, 101);
    const d =
      Math.hypot(
        (r1.lat - r0.lat) * 111_195,
        (r1.lon - r0.lon) * 111_195 * Math.cos((r0.lat * Math.PI) / 180),
      ) || 0;
    expect(Math.abs(d - r0.gs), `aircraft ${i}`).toBeLessThan(5);
  }
});

test("the feed answers like the server: a full snapshot, then deltas", async () => {
  let now = 1_800_000_000;
  const feed = new BenchFeed(1, 10, () => now);
  feed.setFleet(200);
  const api = new ApiClient("/api/v1", feed.fetch);
  const first = await api.live();
  if (first.kind !== "data") throw new Error(JSON.stringify(first));
  expect(first.body.full).toBe(true);
  expect(first.body.upd.id).toHaveLength(200);
  expect(Object.keys(first.body.meta)).toHaveLength(200);

  expect(
    (await api.live({ since: first.body.epoch, etag: first.etag! })).kind,
  ).toBe("not-modified");

  now += 10;
  const next = await api.live({ since: first.body.epoch });
  if (next.kind !== "data") throw new Error(JSON.stringify(next));
  expect(next.body.full).toBe(false);
  expect(next.body.epoch).toBe(first.body.epoch + 1);
  // Most aircraft report every snapshot; the others skip some.
  expect(next.body.upd.id.length).toBeGreaterThan(100);
  expect(next.body.upd.id.length).toBeLessThan(200);
  const i = next.body.upd.id.indexOf(first.body.upd.id[0]);
  expect(next.body.upd.t[i]).toBeGreaterThan(first.body.upd.t[0]);

  feed.setFleet(300); // a new fleet size: a full snapshot
  const grown = await api.live({ since: next.body.epoch });
  if (grown.kind !== "data") throw new Error(JSON.stringify(grown));
  expect(grown.body.full).toBe(true);
  expect(grown.body.upd.id).toHaveLength(300);

  expect((await api.aircraft(feed.chaseId)).kind).toBe("error");

  // The statistics dashboard can be measured too: new numbers per snapshot.
  const stats = await api.stats();
  if (stats.kind !== "data") throw new Error(JSON.stringify(stats));
  expect(stats.body.epoch).toBe(grown.body.epoch);
  expect(stats.body.aircraft.total).toBe(300);
  expect((await api.stats(stats.etag!)).kind).toBe("not-modified");
  now += 10;
  expect((await api.stats(stats.etag!)).kind).toBe("data");
});

test("benchmark options come from the URL, with defaults", () => {
  expect(benchWanted("?bench=1")).toBe(true);
  expect(benchWanted("?bench")).toBe(true);
  expect(benchWanted("?bench=0")).toBe(false);
  expect(benchWanted("")).toBe(false);
  const o = benchOptions("?bench=1&fleet=1000,abc,5000&label=iphone&phase=8");
  expect(o.fleets).toEqual([1000, 5000]);
  expect(o.label).toBe("iphone");
  expect(o.phaseS).toBe(8);
  expect(o.warmupS).toBe(20);
  expect(o.stats).toBe("closed");
  expect(benchOptions("?bench=1&stats=region").stats).toBe("region");
  expect(benchOptions("?bench=1&stats=x").stats).toBe("closed");
  expect(benchOptions("?bench=1&fleet=x&poll=-3")).toMatchObject({
    fleets: [1000, 5000, 10000],
    pollS: 10,
  });
});

test("a longer frame interval is a regression, noise is not", () => {
  const interval = (p50: number, p95: number) => ({ p50, p95 });
  const base = new Map([[10_000, interval(16.7, 18)]]);
  const verdict = (p50: number, p95: number) =>
    frameTimeRegressions(base, new Map([[10_000, interval(p50, p95)]]));
  expect(verdict(16.7, 18)).toEqual([]);
  expect(verdict(17.5, 19)).toEqual([]);
  expect(verdict(10, 10)).toEqual([]);
  expect(verdict(16.7, 33)).toHaveLength(1);
  expect(verdict(33, 33)).toHaveLength(2);
  // Without a measurement there is no pass.
  expect(verdict(NaN, 18)).toHaveLength(1);
  expect(frameTimeRegressions(base, new Map())).toHaveLength(2);
  expect(frameTimeRegressions(new Map(), new Map())).toHaveLength(1);
});
