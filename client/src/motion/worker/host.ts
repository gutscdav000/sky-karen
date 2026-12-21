// The worker side of the motion worker: a MotionModel, or its WebAssembly
// twin (`kernel: "wasm"`), driven by messages. No Worker API here (see
// motion.worker.ts), so tests drive it directly.
import { MotionModel } from "../model.ts";
import { WasmMotionModel, type MotionKernel } from "../wasm/kernel.ts";
import {
  PROTOCOL,
  SentIds,
  applyBatch,
  type FromWorker,
  type InitMessage,
  type ToWorker,
} from "./protocol.ts";

/** Sends a message to the main thread, transferring `transfer`. */
export type PostToMain = (msg: FromWorker, transfer: Transferable[]) => void;

export class MotionWorkerHost {
  private model: MotionModel | WasmMotionModel = new MotionModel();
  private readonly sent = new SentIds();
  private ack = 0;
  /** Messages that arrived while the kernel loads; null when none loads. */
  private queue: ToWorker[] | null = null;

  constructor(
    private readonly post: PostToMain,
    /** Milliseconds; times `draw` for the frame's `drawMs`. */
    private readonly now: () => number = () => performance.now(),
    /** Loads the WebAssembly kernel for `init` with `kernel: "wasm"`. */
    private readonly loadKernel?: () => Promise<MotionKernel>,
  ) {}

  /** Handles one message; reports a failure as an `error` message. */
  handle(msg: ToWorker): void {
    if (this.queue) {
      this.queue.push(msg);
      return;
    }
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
        if (msg.kernel === "wasm") this.startKernel(msg);
        else this.model = new MotionModel(msg.config);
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

  /** Loads the kernel, holding back later messages until it runs. */
  private startKernel(msg: InitMessage): void {
    if (!this.loadKernel)
      throw new Error("this motion worker has no WebAssembly kernel");
    this.queue = [];
    this.loadKernel().then(
      (kernel) => {
        this.model = new WasmMotionModel(kernel, msg.config);
        this.drain();
      },
      (e: unknown) => {
        this.post({ type: "error", message: `motion kernel: ${String(e)}` }, []);
        this.drain();
      },
    );
  }

  private drain(): void {
    const queued = this.queue ?? [];
    this.queue = null;
    for (const m of queued) this.handle(m);
  }
}
