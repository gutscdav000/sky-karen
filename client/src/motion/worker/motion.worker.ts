// The motion worker's entry: wires the message port to MotionWorkerHost.
// spawn.ts starts it; see client/README.md ("Motion worker").
import { MotionWorkerHost } from "./host.ts";
import type { ToWorker } from "./protocol.ts";

// Typed by hand: the webworker lib clashes with the DOM lib of this project.
const scope = self as unknown as {
  postMessage(msg: unknown, transfer: Transferable[]): void;
  onmessage: ((e: MessageEvent<ToWorker>) => void) | null;
};
const host = new MotionWorkerHost((msg, transfer) =>
  scope.postMessage(msg, transfer),
);
scope.onmessage = (e) => host.handle(e.data);
