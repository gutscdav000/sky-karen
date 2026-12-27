// What the benchmark overlay shows, and the result it hands to `npm run bench`.

/**
 * One fleet × phase: the attributes of its `bench.phase` span, for example
 * `frames`, `frames.dropped`, `frame.p95_ms`, `model.frame.p50_ms`,
 * `heap.used_mb` (Chromium only), `view`, `map.status`.
 */
export type PhaseSummary = {
  fleet: number;
  phase: string;
} & Record<string, string | number | boolean>;

export interface BenchResult {
  schema: 1;
  runId: string;
  /** The build's commit (`VITE_COMMIT`), or `dev`. */
  build: string;
  label: string;
  /** When the run started, ISO 8601. */
  timestamp: string;
  userAgent: string;
  devicePixelRatio: number;
  viewport: string;
  /** `?fps=`: `auto` (adaptive), `30` or `60` (forced); see `frames.capped` per phase. */
  frameRate: string;
  /**
   * `?motion=`: where the motion model ran at the end (`main` or `worker`);
   * each phase's `motion.mode` says where it ran then.
   */
  motion: string;
  seed: number;
  fleets: number[];
  warmupS: number;
  phaseS: number;
  pollS: number;
  /** `?stats=`: the statistics dashboard while the phases were measured. */
  stats: string;
  /** True if the page was hidden during the run: its numbers are suspect. */
  hidden: boolean;
  phases: PhaseSummary[];
}

export class BenchStatus {
  state = $state<"running" | "done" | "failed">("running");
  text = $state("Starting");
  error = $state<string>();
  result = $state.raw<BenchResult>();
}
