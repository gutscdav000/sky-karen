// Benchmark mode, off unless the page URL has `?bench=1`. This file stays in
// the main bundle and is tiny; the runner, the synthetic feed and the results
// view are a separate chunk that loads only in benchmark mode. See
// client/README.md ("Benchmark").
import type { Fetch } from "../api/client.ts";
import type { Explorer } from "../state/explorer.svelte.ts";
import type { Dashboard } from "../features/stats/dashboard.svelte.ts";
import type { FrameSegment } from "../telemetry/index.ts";

export const PHASES = ["globe", "region", "map", "chase"] as const;
export type Phase = (typeof PHASES)[number];

/** The statistics dashboard during the measured phases. */
export const STATS_MODES = ["closed", "global", "region"] as const;
export type StatsMode = (typeof STATS_MODES)[number];

/** The run's settings, from the URL. */
export interface BenchOptions {
  /** Fleet sizes, run in this order. */
  fleets: number[];
  seed: number;
  /** Seconds each fleet runs before its first phase. */
  warmupS: number;
  /** Seconds measured per phase. */
  phaseS: number;
  /** Seconds after each camera move before the phase is measured. */
  settleS: number;
  /** Longest extra wait, in seconds, for the map's tiles before the map phase. */
  mapWaitS: number;
  /** Seconds between the synthetic feed's snapshots (`next_poll_s`). */
  pollS: number;
  stats: StatsMode;
  label: string;
}

const DEFAULTS: BenchOptions = {
  fleets: [1000, 5000, 10000],
  seed: 1,
  warmupS: 20,
  phaseS: 10,
  settleS: 2,
  mapWaitS: 8,
  pollS: 10,
  stats: "closed",
  label: "",
};

/** `?bench=1` (or a bare `?bench`) turns benchmark mode on. */
export function benchWanted(search: string): boolean {
  const value = new URLSearchParams(search).get("bench");
  return value !== null && value !== "0" && value !== "false";
}

/**
 * The options in the URL, for example
 * `?bench=1&fleet=1000,5000&label=iphone&phase=8&warmup=15&poll=10&seed=2`.
 * A missing or invalid value keeps its default.
 */
export function benchOptions(search: string): BenchOptions {
  const q = new URLSearchParams(search);
  const num = (name: string, fallback: number, min: number, max: number) => {
    const raw = q.get(name);
    const v = raw === null || raw === "" ? NaN : Number(raw);
    return Number.isFinite(v) && v >= min && v <= max ? v : fallback;
  };
  const fleets = (q.get("fleet") ?? "")
    .split(",")
    .map(Number)
    .filter((n) => Number.isInteger(n) && n >= 1 && n <= 50_000);
  return {
    fleets: fleets.length ? fleets : DEFAULTS.fleets,
    seed: Math.trunc(num("seed", DEFAULTS.seed, 0, 2 ** 31)),
    warmupS: num("warmup", DEFAULTS.warmupS, 0, 600),
    phaseS: num("phase", DEFAULTS.phaseS, 1, 600),
    settleS: num("settle", DEFAULTS.settleS, 0, 60),
    mapWaitS: num("mapWait", DEFAULTS.mapWaitS, 0, 120),
    pollS: num("poll", DEFAULTS.pollS, 1, 120),
    stats: STATS_MODES.find((m) => m === q.get("stats")) ?? DEFAULTS.stats,
    label: (q.get("label") ?? "").slice(0, 80),
  };
}

/** A benchmark run: the feed it serves and the script it drives. */
export interface Bench {
  readonly options: BenchOptions;
  /** The synthetic /api/v1 that the live source polls. */
  readonly fetch: Fetch;
  /** The fleet × phase being measured now, for the frame telemetry. */
  segment(): FrameSegment | undefined;
  /** Runs the script on the app and its dashboard, then shows the results. */
  start(app: Explorer, dashboard: Dashboard): void;
}

/** Loads the benchmark chunk. */
export async function loadBench(search: string): Promise<Bench> {
  const { createBench } = await import("./run.ts");
  return createBench(benchOptions(search));
}
