// The motion worker in the same thread, for tests: a fake port that clones
// each message with structuredClone, transferring its buffers as postMessage
// does.
import type { WorkerLike } from "../src/motion/worker/client.ts";
import { MotionWorkerHost } from "../src/motion/worker/host.ts";
import type { FromWorker, ToWorker } from "../src/motion/worker/protocol.ts";

/** A worker in this thread: messages wait in queues until `pump`. */
export function fakeWorker(now = () => 0) {
  const toWorker: ToWorker[] = [];
  const toMain: FromWorker[] = [];
  const sent: ToWorker[] = [];
  let onMessage: (m: FromWorker) => void = () => {};
  let onError: (r: string) => void = () => {};
  let terminated = false;
  let alter = (msg: FromWorker) => msg;
  const host = new MotionWorkerHost(
    (msg, transfer) => toMain.push(structuredClone(msg, { transfer })),
    now,
  );
  const worker: WorkerLike = {
    post(msg, transfer) {
      sent.push(msg);
      toWorker.push(structuredClone(msg, { transfer }));
    },
    listen(m, e) {
      onMessage = m;
      onError = e;
    },
    terminate() {
      terminated = true;
    },
  };
  return {
    worker,
    host,
    sent,
    get terminated() {
      return terminated;
    },
    error: (reason: string) => onError(reason),
    /** Changes every message from the worker from now on. */
    alter: (fn: typeof alter) => void (alter = fn),
    /** Delivers every queued message, both ways. */
    pump() {
      while (toWorker.length) host.handle(toWorker.shift()!);
      while (toMain.length) onMessage(alter(toMain.shift()!));
    },
  };
}
