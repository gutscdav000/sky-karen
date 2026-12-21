import { expect, test } from "vitest";
import { PerspectiveCamera } from "three";
import { ApiClient } from "../src/api/client.ts";
import { BenchFeed } from "../src/bench/feed.ts";
import { LiveSource } from "../src/data/live/source.ts";
import type { LiveResponse } from "../src/api/types.ts";
import type { Flight } from "../src/domain/flight.ts";
import { earthPoint } from "../src/rendering/camera/orbit.ts";
import { createFleet } from "../src/rendering/aircraft/fleet.ts";
import { GlobeJets } from "../src/rendering/aircraft/globe-jets.ts";
import { KeyMap } from "../src/rendering/aircraft/thinning.ts";
import { globeHeight } from "../src/rendering/height.ts";

/** A live source fed two snapshots of the benchmark fleet, 10 s apart. */
async function liveFleet(n: number) {
  let now = 1_800_000_000;
  const feed = new BenchFeed(7, 10, () => now);
  feed.setFleet(n);
  const api = new ApiClient("/api/v1", feed.fetch);
  const source = new LiveSource({
    label: "test",
    client: api,
    now: () => now,
  });
  let last: LiveResponse | undefined;
  for (let i = 0; i < 2; i++) {
    const r = await api.live(last ? { since: last.epoch } : {});
    if (r.kind !== "data") throw new Error(JSON.stringify(r));
    last = r.body;
    source.onPoll({
      kind: "data",
      body: last,
      sentS: last.server_time,
      receivedS: last.server_time,
    });
    now += 10;
  }
  return { source, now, last: last! };
}

function camera(lon: number, lat: number, range: number) {
  const c = new PerspectiveCamera(42, 1280 / 800, 0.001, 100);
  c.position.copy(earthPoint([lon, lat]).multiplyScalar(range));
  c.lookAt(0, 0, 0);
  c.updateMatrixWorld();
  return c;
}

test("the fast path writes the same instances as Flight.position", async () => {
  const { source, now } = await liveFleet(300);
  const live = source.flights();
  // A flight of another source goes through Flight.position on both paths.
  const other: Flight = {
    icao24: "abcdef",
    callsign: "OTHER",
    position: () => ({ lon: 8.6, lat: 50.1, altitude: 3000, heading: 45 }),
  };
  const selected = live[3];
  const list = [other, ...live]; // first, so it wins its screen cell
  // Start every fade-in between the two snapshots, then draw during it.
  const t0 = now - source.renderDelayS() - 15;
  source.fleetFrame(t0);
  const t = t0 + 0.25; // half way through the 0.5 s fade-in
  const view = camera(10, 45, 2.2);

  const fast = new GlobeJets(),
    slow = new GlobeJets();
  const a = createFleet(list.length),
    b = createFleet(list.length);
  fast.convert(list, selected, t, globeHeight, source.fleetFrame(t));
  slow.convert(list, selected, t, globeHeight);
  const count = fast.place(a, view, 1280, 800);
  expect(slow.place(b, view, 1280, 800)).toBe(count);
  expect(count).toBeGreaterThan(20);

  const ma = a.mesh.instanceMatrix.array,
    mb = b.mesh.instanceMatrix.array;
  for (let i = 0; i < count * 16; i++)
    expect(Math.abs(ma[i] - mb[i]), `value ${i}`).toBeLessThanOrEqual(
      1e-6 * Math.max(1, Math.abs(mb[i])),
    );
  const alpha = (f: typeof a) =>
    [...f.mesh.geometry.getAttribute("instanceOpacity").array].slice(0, count);
  expect(alpha(a)).toEqual(alpha(b));
  expect(alpha(a).some((x) => x > 0 && x < 1)).toBe(true);
  const picks = (j: GlobeJets) =>
    Array.from({ length: count }, (_, i) => j.picked(i));
  expect(picks(fast)).toEqual(picks(slow));
  expect(picks(fast)).not.toContain(selected);
  expect(picks(fast)).toContain(other);
  expect(fast.picked(count)).toBeUndefined();
});

test("a FleetFrame claims only its own source's drawn flights", async () => {
  const { source, now, last } = await liveFleet(20);
  const { source: second } = await liveFleet(20);
  const t = now - source.renderDelayS() - 15;
  const frame = source.fleetFrame(t);
  const [first] = source.flights();
  expect(frame.slotOf(first)).toBeGreaterThanOrEqual(0);
  expect(frame.slotOf(second.flights()[0])).toBeUndefined();
  // Removed by the server: no longer drawn.
  source.onPoll({
    kind: "data",
    body: {
      ...last,
      full: false,
      epoch: last.epoch + 1,
      upd: Object.fromEntries(
        Object.keys(last.upd).map((k) => [k, []]),
      ) as unknown as LiveResponse["upd"],
      meta: {},
      rm: [first.icao24],
    },
    sentS: now,
    receivedS: now,
  });
  expect(source.fleetFrame(t + 0.1).slotOf(first)).toBe(-1);
});

test("a key map forgets its keys on reset and grows when asked", () => {
  const cells = new KeyMap();
  cells.reset(4);
  expect(cells.add(-70000)).toBe(true);
  expect(cells.add(-70000)).toBe(false);
  expect(cells.add(65536)).toBe(true);
  cells.count(65536);
  expect(cells.get(65536)).toBe(2);
  expect(cells.get(7)).toBeNaN();
  cells.reset(1000);
  expect(cells.add(-70000)).toBe(true);
  for (let i = 0; i < 1000; i++) expect(cells.add(i * 65536 + 3)).toBe(true);
  for (let i = 0; i < 1000; i++) expect(cells.add(i * 65536 + 3)).toBe(false);
});
