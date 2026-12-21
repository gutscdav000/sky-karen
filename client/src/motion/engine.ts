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
>;
