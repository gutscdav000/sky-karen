// F-26: which time the day/night shading shows, and its default.
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { SimSource, StubLiveSource } from "../src/data.ts";
import type { TraceResult } from "../src/data.ts";
import { toTrace } from "../src/data/live/trace.ts";
import type { TraceResponse } from "../src/api/types.ts";
import { nightDefault } from "../src/features/day-night/default.ts";
import fixture from "../../contracts/fixtures/v1/trace.json";

let Explorer: typeof import("../src/state/explorer.svelte.ts").Explorer;
beforeAll(async () => {
  globalThis.matchMedia ??= (() => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof matchMedia;
  ({ Explorer } = await import("../src/state/explorer.svelte.ts"));
});
afterEach(() => vi.useRealTimers());

describe("the time of the shading", () => {
  const now = Date.parse("2026-06-21T18:00:00Z") / 1000;

  test("live: the current UTC time, not the delayed time of the aircraft", () => {
    vi.useFakeTimers({ now: now * 1000 });
    const app = new Explorer(new StubLiveSource());
    app.tick(0);
    expect(app.delayS).toBeGreaterThan(0);
    expect(app.solarTime).toBe(now);
    vi.advanceTimersByTime(60_000);
    app.tick(60);
    expect(app.solarTime).toBe(now + 60);
  });

  test("simulator: the scrubbed time of today's UTC day", () => {
    vi.useFakeTimers({ now: now * 1000 });
    const app = new Explorer(new SimSource());
    app.seek(6 * 3600 + 30);
    expect(app.solarTime).toBe(Date.parse("2026-06-21T06:00:30Z") / 1000);
  });

  test("flight history: the scrubbed time, and the current time at the live end", async () => {
    const trace = toTrace(fixture as TraceResponse);
    const at = Math.floor((trace.legs[0].start + trace.legs[0].end) / 2);
    const end = trace.legs[trace.legs.length - 1].end + 1000;
    vi.useFakeTimers({ now: end * 1000 });
    const source = new StubLiveSource();
    const icao24 = source.flights()[0].icao24;
    const app = new Explorer(
      Object.assign(source, {
        trace: async (): Promise<TraceResult> => ({ kind: "found", trace }),
      }),
    );
    app.playing = false;
    app.track(icao24);
    await vi.advanceTimersByTimeAsync(0);
    app.tick(0);
    expect(app.solarTime).toBe(end);
    app.scrubTo(at);
    app.tick(0);
    expect(app.scrub?.t).toBe(at);
    expect(app.solarTime).toBe(at);
    app.toLive();
    app.tick(0);
    expect(app.solarTime).toBe(end);
    app.untrack();
  });
});

describe("the default of the toggle", () => {
  test.each([
    ["a laptop", { hardwareConcurrency: 8, deviceMemory: 8 }, true],
    ["no memory figure (Safari)", { hardwareConcurrency: 4 }, true],
    ["nothing known", {}, true],
    ["little memory", { hardwareConcurrency: 8, deviceMemory: 4 }, false],
    ["few cores", { hardwareConcurrency: 2, deviceMemory: 8 }, false],
  ])("%s", (_name, device, on) => {
    expect(nightDefault(device, "")).toBe(on);
  });

  test("the URL overrides it", () => {
    const low = { hardwareConcurrency: 2 },
      high = { hardwareConcurrency: 8 };
    expect(nightDefault(low, "?night=1")).toBe(true);
    expect(nightDefault(high, "?night=0")).toBe(false);
    expect(nightDefault(high, "?night=maybe")).toBe(true);
  });
});
