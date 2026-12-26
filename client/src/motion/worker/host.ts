// The worker side of the motion worker: a MotionModel driven by messages.
// No Worker API here (see motion.worker.ts), so tests drive it directly.
import { MotionModel } from "../model.ts";
import {
  PROTOCOL,
  SentIds,
  applyBatch,
  type FromWorker,
  type ToWorker,
} from "./protocol.ts";

/** Sends a message to the main thread, transferring `transfer`. */
export type PostToMain = (msg: FromWorker, transfer: Transferable[]) => void;

export class MotionWorkerHost {
  private model = new MotionModel();
  private readonly sent = new SentIds();
  private ack = 0;

  constructor(
    private readonly post: PostToMain,
    /** Milliseconds; times `draw` for the frame's `drawMs`. */
    private readonly now: () => number = () => performance.now(),
  ) {}

  /** Handles one message; reports a failure as an `error` message. */
  handle(msg: ToWorker): void {
    try {
      this.dispatch(msg);
    } catch (e) {
      this.post({ type: "error", message: (e as Error).message }, []);
    }
  }

  private dispatch(msg: ToWorker): void {
    switch (msg.type) {
      case "init":
        if (msg.protocol !== PROTOCOL)
          throw new Error(
            `motion worker protocol ${PROTOCOL}, main thread ${msg.protocol}`,
          );
        this.model = new MotionModel(msg.config);
        return;
      case "poll":
        applyBatch(this.model, msg);
        this.ack = msg.seq;
        return;
      case "draw": {
        if (msg.buffer) this.model.adopt(msg.buffer);
        const start = this.now();
        const f = this.model.draw(msg.serverNow);
        const drawMs = this.now() - start;
        const { from, to, changes } = this.sent.diff(f.ids, f.count);
        this.post(
          {
            type: "frame",
            serverNow: msg.serverNow,
            time: f.time,
            count: f.count,
            buffer: f.buffer,
            ack: this.ack,
            from,
            to,
            changes,
            drawMs,
          },
          [f.buffer],
        );
      }
    }
  }
}
