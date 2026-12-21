// Starts the motion worker as a module worker that Vite bundles.
import type { WorkerLike } from "./client.ts";

/** A new motion worker; throws where module workers are unavailable. */
export function spawnMotionWorker(): WorkerLike {
  const w = new Worker(new URL("./motion.worker.ts", import.meta.url), {
    type: "module",
    name: "motion",
  });
  return {
    post: (msg, transfer) => w.postMessage(msg, transfer),
    listen(onMessage, onError) {
      w.onmessage = (e) => onMessage(e.data);
      w.onerror = (e) => {
        e.preventDefault();
        onError(e.message || "the motion worker failed to start or threw");
      };
      w.onmessageerror = () => onError("a worker message could not be read");
    },
    terminate: () => w.terminate(),
  };
}
