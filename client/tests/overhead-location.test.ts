// F-17: the location gates the control, is asked for at most once, and is
// never stored.
import { expect, test } from "vitest";
import { watchLocation } from "../src/features/overhead/location.ts";
import type { Fix } from "../src/features/overhead/nearby.ts";

type State = "granted" | "denied" | "prompt";

/** A browser with a scripted permission; `asks` counts watches started. */
function browser(state: State | undefined, stored = new Map<string, string>()) {
  let ok: PositionCallback | undefined;
  let fail: PositionErrorCallback | undefined;
  const status = Object.assign(new EventTarget(), { state: state ?? "prompt" });
  const b = {
    asks: 0,
    watching: false,
    stored,
    seen: [] as (Fix | undefined)[],
    ports: {
      geolocation: {
        watchPosition(a: PositionCallback, e?: PositionErrorCallback | null) {
          b.asks++;
          b.watching = true;
          ok = a;
          fail = e ?? undefined;
          return b.asks;
        },
        clearWatch() {
          b.watching = false;
        },
      },
      permissions: state && {
        query: async () => status as unknown as PermissionStatus,
      },
      storage: {
        getItem: (k: string) => stored.get(k) ?? null,
        setItem: (k: string, v: string) => void stored.set(k, v),
      },
    },
    fix: (latitude: number, longitude: number, accuracy: number = 20) =>
      ok!({
        coords: { latitude, longitude, accuracy },
      } as GeolocationPosition),
    error: (code: 1 | 2 | 3) => fail!({ code } as GeolocationPositionError),
    change(to: State) {
      status.state = to;
      status.dispatchEvent(new Event("change"));
    },
    async start() {
      const stop = watchLocation(b.ports, (f) => b.seen.push(f));
      await new Promise((r) => setTimeout(r, 0));
      return stop;
    },
    last: () => b.seen[b.seen.length - 1],
  };
  return b;
}

test("granted: a fix arrives, moves, and clears when unavailable", async () => {
  const b = browser("granted");
  await b.start();
  expect(b.last()).toBeUndefined();
  b.fix(50, 8);
  expect(b.last()).toEqual({ lat: 50, lon: 8, accuracyM: 20 });
  b.fix(51, 9);
  expect(b.last()).toMatchObject({ lat: 51, lon: 9 });
  b.error(2);
  expect(b.last()).toBeUndefined();
  // Still watching: the location can come back without a new request.
  expect(b.watching).toBe(true);
  b.fix(50, 8);
  expect(b.last()).toMatchObject({ lat: 50 });
  expect(b.asks).toBe(1);
});

test("an invalid or useless fix does not count", async () => {
  const b = browser("granted");
  await b.start();
  b.fix(50, 8);
  const invalid: [number, number, number][] = [
    [NaN, 8, 20],
    [91, 8, 20],
    [50, 181, 20],
    [50, 8, NaN],
    [50, 8, 50_000], // wider than the 25-mile circle
  ];
  for (const bad of invalid) {
    b.fix(...bad);
    expect(b.last(), String(bad)).toBeUndefined();
  }
});

test("denied: nothing is asked; a later grant starts without a reload", async () => {
  const b = browser("denied");
  await b.start();
  expect(b.asks).toBe(0);
  b.change("granted");
  expect(b.asks).toBe(1);
  b.fix(50, 8);
  expect(b.last()).toBeDefined();
});

test.each(["denied", "prompt"] as const)(
  "revoked to %s: the fix clears, the watch ends, no new prompt",
  async (to) => {
    const b = browser("granted");
    await b.start();
    b.fix(50, 8);
    b.change(to);
    expect(b.last()).toBeUndefined();
    expect(b.watching).toBe(false);
    expect(b.asks).toBe(1);
    // A late callback of the ended watch changes nothing.
    b.fix(50, 8);
    expect(b.last()).toBeUndefined();
  },
);

test("prompts once: not again after a refusal, a dismissal or a reload", async () => {
  const stored = new Map<string, string>();
  const first = browser("prompt", stored);
  await first.start();
  expect(first.asks).toBe(1);
  first.error(1);
  expect(first.last()).toBeUndefined();
  expect(first.watching).toBe(false);
  const second = browser("prompt", stored);
  await second.start();
  expect(second.asks).toBe(0);
  // Also when the first prompt was never answered.
  const ignored = new Map<string, string>();
  await browser("prompt", ignored).start();
  const later = browser("prompt", ignored);
  await later.start();
  expect(later.asks).toBe(0);
});

test("a temporary grant is not asked for again on a later visit", async () => {
  const stored = new Map<string, string>();
  const first = browser("prompt", stored);
  await first.start();
  first.fix(50, 8);
  first.fix(50, 9);
  const second = browser("prompt", stored);
  await second.start();
  expect(second.asks).toBe(0);
  // Granted again in the browser's settings: it starts without a prompt.
  second.change("granted");
  expect(second.asks).toBe(1);
  const third = browser("granted", stored);
  await third.start();
  expect(third.asks).toBe(1);
});

test("a grant revoked to the prompt state is not asked for after a reload", async () => {
  const stored = new Map<string, string>();
  const first = browser("granted", stored);
  await first.start();
  first.fix(50, 8);
  first.change("prompt");
  const second = browser("prompt", stored);
  await second.start();
  expect(second.asks).toBe(0);
});

test("without the Permissions API it asks once; without storage or geolocation, never", async () => {
  const b = browser(undefined);
  await b.start();
  expect(b.asks).toBe(1);
  // It cannot tell whether a later visit would prompt, so it does not try.
  b.fix(50, 8);
  const later = browser(undefined, b.stored);
  await later.start();
  expect(later.asks).toBe(0);
  const c = browser("prompt");
  c.ports.storage.setItem = () => {
    throw new Error("blocked");
  };
  await c.start();
  expect(c.asks).toBe(0);
  expect(() =>
    watchLocation({ ...b.ports, geolocation: undefined }, () => {}),
  ).not.toThrow();
});

test("the location itself is never stored", async () => {
  const b = browser("granted");
  await b.start();
  b.fix(50.12345, 8.54321);
  expect(JSON.stringify([...b.stored])).not.toMatch(/50\.1|8\.5/);
});

test("stopping ends the watch and ignores later events", async () => {
  const b = browser("granted");
  const stop = await b.start();
  stop();
  expect(b.watching).toBe(false);
  b.change("denied");
  b.change("granted");
  expect(b.asks).toBe(1);
});
