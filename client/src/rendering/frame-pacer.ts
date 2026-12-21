// How often the render loop draws: the one place that decides. It draws at
// up to 60 fps (every animation frame on a 60 Hz display, every second one on
// a 120 Hz display) while the recent frames fit the budget, and falls back to about 30 fps when they do not. `?fps=30` forces
// the cap and `?fps=60` removes it, for benchmarks and for testing a device.

export type RateMode = "auto" | "30" | "60";

/** The time one frame has at 60 Hz. */
export const FRAME_BUDGET_MS = 1000 / 60;
/** Cap when the p95 frame cost of a window is above 60 % of the budget. */
export const CAP_ABOVE_MS = 0.6 * FRAME_BUDGET_MS;
/** Uncap when it is below 40 %. The gap between the two stops flapping. */
export const UNCAP_BELOW_MS = 0.4 * FRAME_BUDGET_MS;
/** Frames per decision. About 1 s at 60 fps, 2 s at 30 fps. */
export const WINDOW_FRAMES = 60;
/** A capped loop draws once at least this long after its last frame. */
export const CAPPED_GAP_MS = 30;
/**
 * An uncapped loop waits at least this long, so a 120 Hz display draws at
 * 60 fps. It is below 16.7 ms because animation frame times jitter.
 */
export const FULL_GAP_MS = 12;

/** `?fps=30` and `?fps=60` override the choice; anything else is automatic. */
export function rateMode(search: string | URLSearchParams): RateMode {
  const value = new URLSearchParams(search).get("fps");
  return value === "30" || value === "60" ? value : "auto";
}

export class FramePacer {
  /** Reused by telemetry: no allocation per frame. */
  readonly rate: { mode: RateMode; capped: boolean };
  private readonly costs = new Float64Array(WINDOW_FRAMES);
  private readonly sorted = new Float64Array(WINDOW_FRAMES);
  private count = 0;
  private started = 0;

  constructor(
    mode: RateMode = "auto",
    private readonly clock: () => number = () => performance.now(),
  ) {
    this.rate = { mode, capped: mode === "30" };
  }

  /** Whether to draw at animation frame time `now`, `last` being the last draw. */
  due(now: number, last: number): boolean {
    return now - last >= (this.rate.capped ? CAPPED_GAP_MS : FULL_GAP_MS);
  }

  /** Call before drawing a frame. */
  begin(): void {
    this.started = this.clock();
  }

  /** Call after it: records the frame's cost and, once a window is full, decides. */
  end(): void {
    if (this.rate.mode !== "auto") return;
    this.costs[this.count++] = this.clock() - this.started;
    if (this.count < WINDOW_FRAMES) return;
    this.count = 0;
    this.sorted.set(this.costs);
    this.sorted.sort();
    const p95 = this.sorted[Math.ceil(0.95 * WINDOW_FRAMES) - 1];
    if (p95 > CAP_ABOVE_MS) this.rate.capped = true;
    else if (p95 < UNCAP_BELOW_MS) this.rate.capped = false;
  }
}
