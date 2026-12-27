// The main-thread side of the motion worker: a MotionEngine whose model runs
// in a worker. Pure apart from the WorkerLike port, so tests connect it to a
// MotionWorkerHost in the same thread.
//
// Each `draw(serverNow)` uses the newest frame the worker has delivered, then
// asks it to draw the next one, for serverNow plus one frame interval (the
// mean gap between recent draw calls). So the worker draws while the main
// thread renders, and the positions used are about one frame interval old
// at most (the frame's age, see `MotionFrame.serverNow`). One request is in
// flight at a time.
import { drawDelayS, motionConfig, type MotionConfig } from "../config.ts";
import { MotionFrame, usableSample, type MotionSample } from "../model.ts";
import type { MotionEngine } from "../engine.ts";
import {
  BatchBuilder,
  Membership,
  PROTOCOL,
  SlotTable,
  type FrameMessage,
  type FromWorker,
  type ToWorker,
} from "./protocol.ts";

/** The worker as the engine sees it; spawn.ts adapts a real `Worker`. */
export interface WorkerLike {
  post(msg: ToWorker, transfer: Transferable[]): void;
  /** Sets the handlers of the worker's messages and of its failures. */
  listen(
    onMessage: (msg: FromWorker) => void,
    onError: (reason: string) => void,
  ): void;
  terminate(): void;
}

export interface WorkerMotionOptions {
  config?: Partial<MotionConfig>;
  /**
   * Called once if the worker fails (an error, a bad message, or no frame
   * within `timeoutMs` and 10 draw calls). The engine stops; the caller replaces it.
   */
  onFailure(reason: string): void;
  /** Called with the worker's draw time (ms) of each frame put to use. */
  onFrame?(drawMs: number): void;
  /** Wall clock in ms, for the timeout. */
  now?: () => number;
  /** How long a draw request may go unanswered, ms. */
  timeoutMs?: number;
}

/** Draw calls further apart than this do not change the cadence. */
const MAX_GAP_S = 0.25;
/**
 * Draw calls a request may stay unanswered before the timeout counts. A
 * hidden or frozen page makes none, so a resumed page does not fail at once.
 */
const MIN_WAITS = 10;
const CADENCE_ALPHA = 0.2;

export class WorkerMotion implements MotionEngine {
  private cfg: MotionConfig;
  private readonly table = new SlotTable();
  private readonly frame = new MotionFrame(this.table.slots);
  private readonly members = new Membership();
  private batch = new BatchBuilder();
  private seq = 0;
  private flushQueued = false;
  /** The newest delivered frame not yet in use. */
  private next: FrameMessage | undefined;
  /** A buffer to hand back with the next request. */
  private spare: ArrayBuffer | undefined;
  private inFlight = false;
  private sentAt = 0;
  /** Draw requests sent; the frame in use answers number `used`. */
  private requests = 0;
  private used = 0;
  /** The first request whose frame is up to date; see `expire`. */
  private firstCurrent = 0;
  /** Draw calls since the request in flight was sent. */
  private waits = 0;
  private lastServerNow = NaN;
  /** Mean seconds between draw calls. */
  private interval = 1 / 60;
  private failed = false;
  private readonly now: () => number;
  private readonly timeoutMs: number;

  constructor(
    private readonly worker: WorkerLike,
    private readonly options: WorkerMotionOptions,
  ) {
    this.cfg = motionConfig(options.config);
    this.now = options.now ?? (() => performance.now());
    this.timeoutMs = options.timeoutMs ?? 2000;
    this.frame.ids = this.table.ids;
    worker.listen(
      (msg) => this.receive(msg),
      (reason) => this.fail(reason),
    );
    this.post({ type: "init", protocol: PROTOCOL, config: this.cfg });
  }

  get config(): Readonly<MotionConfig> {
    return this.cfg;
  }

  get delayS(): number {
    return drawDelayS(this.cfg);
  }

  /** True once the worker failed; see `onFailure`. */
  get dead(): boolean {
    return this.failed;
  }

  expire(): void {
    this.firstCurrent = this.requests + 1;
  }

  get current(): boolean {
    return this.used >= this.firstCurrent;
  }

  setNextPollS(seconds: number): void {
    if (seconds === this.cfg.nextPollS) return;
    this.cfg = motionConfig({ ...this.cfg, nextPollS: seconds });
    this.flush(); // The new value applies after the ops before it.
    this.batch.setNextPollS(seconds);
    this.queueFlush();
  }

  ingest(id: string, sample: MotionSample, serverNow: number): void {
    if (!usableSample(sample)) return;
    this.batch.ingest(id, sample, serverNow);
    this.members.add(id, this.seq + 1);
    this.queueFlush();
  }

  remove(id: string): void {
    this.batch.remove(id);
    this.members.remove(id, this.seq + 1);
    this.queueFlush();
  }

  has(id: string): boolean {
    return this.members.has(id, this.table);
  }

  /**
   * The newest frame from the worker (empty until the first arrives); asks
   * for the next. The frame and its arrays stay valid until the next call.
   */
  draw(serverNow: number): MotionFrame {
    if (this.failed) return this.frame;
    this.flush();
    if (this.next) this.use(this.next);
    // Only a call past the last one is a new frame: a read at an earlier
    // time (the card reads at whole seconds) neither moves the cadence nor
    // asks for a frame.
    const gap = serverNow - this.lastServerNow;
    const ahead = !(gap <= 0); // NaN on the first call.
    if (ahead) {
      if (gap < MAX_GAP_S)
        this.interval += CADENCE_ALPHA * (gap - this.interval);
      this.lastServerNow = serverNow;
    }
    if (!this.inFlight) {
      if (ahead) this.request(serverNow + this.interval);
    } else if (
      ++this.waits >= MIN_WAITS &&
      this.now() - this.sentAt > this.timeoutMs
    )
      this.fail(`no frame from the motion worker in ${this.timeoutMs} ms`);
    return this.frame;
  }

  private request(serverNow: number): void {
    const buffer = this.spare;
    this.spare = undefined;
    this.inFlight = true;
    this.requests++;
    this.waits = 0;
    this.sentAt = this.now();
    this.post({ type: "draw", serverNow, buffer }, buffer ? [buffer] : []);
  }

  /** Sends the pending batch now. */
  flush(): void {
    const msg = this.batch.take(this.seq + 1);
    if (!msg) return;
    this.seq++;
    this.post(msg, [msg.data.buffer]);
  }

  private queueFlush(): void {
    if (this.flushQueued) return;
    this.flushQueued = true;
    queueMicrotask(() => {
      this.flushQueued = false;
      if (!this.failed) this.flush();
    });
  }

  private receive(msg: FromWorker): void {
    if (this.failed) return;
    if (msg.type === "error") return this.fail(msg.message);
    // One request is in flight, so one frame waits at most; keep the newest.
    if (this.next) this.spare = this.next.buffer;
    this.next = msg;
    this.inFlight = false;
  }

  /** Puts delivered frame `msg` to use; its old buffer becomes the spare. */
  private use(msg: FrameMessage): void {
    this.next = undefined;
    try {
      this.table.apply(msg);
    } catch (e) {
      return this.fail((e as Error).message);
    }
    // `draw` uses a frame before it asks for the next one.
    this.used = this.requests;
    const f = this.frame;
    if (f.capacity > 0 && !f.detached) this.spare = f.buffer;
    f.attach(msg.buffer);
    f.count = msg.count;
    f.serverNow = msg.serverNow;
    f.time = msg.time;
    this.members.acknowledge(msg.ack);
    this.options.onFrame?.(msg.drawMs);
  }

  private post(msg: ToWorker, transfer: Transferable[] = []): void {
    try {
      this.worker.post(msg, transfer);
    } catch (e) {
      this.fail((e as Error).message);
    }
  }

  private fail(reason: string): void {
    if (this.failed) return;
    this.failed = true;
    this.worker.terminate();
    this.options.onFailure(reason);
  }
}
