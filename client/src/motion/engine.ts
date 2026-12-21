import type { MotionModel } from "./model.ts";

/**
 * Where the motion model runs: on the main thread, in a Web Worker, or in a
 * Web Worker with its math in WebAssembly (motion/wasm/).
 */
export type MotionMode = "main" | "worker" | "wasm";

/**
 * What a live source needs from the motion model. `MotionModel` is the
 * main-thread engine; `WorkerMotion` (motion/worker/) runs one in a worker.
 */
export type MotionEngine = Pick<
  MotionModel,
  "config" | "delayS" | "setNextPollS" | "ingest" | "remove" | "has" | "draw"
>;
