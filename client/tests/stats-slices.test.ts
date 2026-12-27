// F-24: the regional count shares the main thread with the map's frames. This
// bounds the work it does at a time, whatever the machine; `npm run
// bench:stats` measures the frame times themselves.
import { expect, test, vi } from "vitest";
import type { Flight } from "../src/domain/flight.ts";
import type { Explorer } from "../src/state/explorer.svelte.ts";
import { Dashboard } from "../src/features/stats/dashboard.svelte.ts";

test("a count of a full sky lets frames in after each 200 aircraft", async () => {
  let reads = 0;
  const flights = Array.from({ length: 10_000 }, (_, i): Flight => ({
    icao24: i.toString(16).padStart(6, "0"),
    callsign: `DLH${i}`,
    position: () => {
      reads++;
      return { lat: 50, lon: 8, altitude: 30_000, heading: 0, speed: 400 };
    },
  }));
  const perTask: number[] = [];
  const setTimeout = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((
    fn: () => void,
    ms?: number,
  ) => {
    perTask.push(reads);
    reads = 0;
    return setTimeout(fn, ms);
  }) as typeof setTimeout);
  try {
    const app = { source: {}, flights, now: 0 } as unknown as Explorer;
    const dashboard = new Dashboard(app);
    dashboard.show();
    await vi.waitFor(
      () => expect(dashboard.region?.aircraft.total).toBe(10_000),
      10_000,
    );
  } finally {
    vi.restoreAllMocks();
  }
  expect(Math.max(...perTask, reads)).toBeLessThanOrEqual(200);
  expect(perTask.length).toBeGreaterThanOrEqual(49);
});
