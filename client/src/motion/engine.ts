import type { MotionModel } from "./model.ts";

/** Where the motion model runs: on the main thread, or in a Web Worker. */
export type MotionMode = "main" | "worker";

/**
 * What a live source needs from the motion model. `MotionModel` is the
 * main-thread engine; `WorkerMotion` (motion/worker/) runs one in a worker.
 */
export type MotionEngine = Pick<
  MotionModel,
  "config" | "delayS" | "setNextPollS" | "ingest" | "remove" | "has" | "draw"
> & {
  /**
   * Time jumps, as after a pause: frames asked for before this call are out
   * of date, and so is what they show.
   */
  expire(): void;
  /** Whether the last frame was asked for after the last `expire()`. */
  readonly current: boolean;
};
