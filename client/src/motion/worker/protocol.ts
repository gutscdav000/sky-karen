// The messages between the main thread and the motion worker, and the pure
// bookkeeping on each side: the batch of samples of one poll, and the slot
// table (which aircraft owns which MotionFrame slot), kept in step by
// version. No DOM and no Worker here, so it is unit-tested in Node.
//
//   main                                   worker
//   init {config, kernel?}           ──▶   new MotionModel or WasmMotionModel
//   poll {seq, nextPollS?, ops}      ──▶   setNextPollS, remove / ingest
//   draw {serverNow, buffer?}        ──▶   adopt buffer, draw, diff ids
//                                    ◀──   frame {buffer, count, ack,
//                                                 from, to, changes, drawMs}
//
// Frame buffers are transferred both ways, never copied: the main thread
// reads one while the worker fills the other (ping-pong), and hands the
// older one back with its next draw request.
import type { MotionConfig } from "../config.ts";
import type { MotionSample } from "../model.ts";

/** Bumped when a message changes shape. */
export const PROTOCOL = 2;

export interface InitMessage {
  type: "init";
  protocol: number;
  config: Partial<MotionConfig>;
  /** The model's math: TypeScript (default), or the WebAssembly kernel. */
  kernel?: MotionKernelKind;
}

/** Which implementation of the motion model the worker runs. */
export type MotionKernelKind = "js" | "wasm";

/**
 * One batch of model changes, in call order. Op k is `ids[k]` with
 * `data[k * STRIDE ..]`: t, lat, lon, alt, gs, trk, vr, serverNow (null as
 * NaN). A NaN t marks a removal: an ingest with a NaN t is never sent.
 */
export interface PollMessage {
  type: "poll";
  /** 1, 2, 3, …: the frame that has applied this batch acknowledges it. */
  seq: number;
  /** Applied before the ops. */
  nextPollS?: number;
  ids: string[];
  data: Float64Array;
}

export interface DrawMessage {
  type: "draw";
  serverNow: number;
  /** A frame buffer handed back for the worker to draw into. */
  buffer?: ArrayBuffer;
}

export type ToWorker = InitMessage | PollMessage | DrawMessage;

/** Slot `slot` now belongs to `id`; null frees it. */
export type IdChange = readonly [slot: number, id: string | null];

export interface FrameMessage {
  type: "frame";
  /** The server time the frame was drawn for. */
  serverNow: number;
  /** MotionFrame.count. */
  count: number;
  /** The MotionFrame buffer, transferred. */
  buffer: ArrayBuffer;
  /** The seq of the last poll batch applied before the draw. */
  ack: number;
  /** The slot-table version before and after `changes`. */
  from: number;
  to: number;
  changes: IdChange[];
  /** Time the worker spent in `MotionModel.draw`, ms. */
  drawMs: number;
}

export interface ErrorMessage {
  type: "error";
  message: string;
}

export type FromWorker = FrameMessage | ErrorMessage;

export const STRIDE = 8;

const num = (x: number | null) => (x === null ? NaN : x);
const opt = (x: number) => (Number.isNaN(x) ? null : x);

/** Collects ingest and remove calls into one `PollMessage`. */
export class BatchBuilder {
  private ids: string[] = [];
  private data: number[] = [];
  private nextPollS: number | undefined;

  get empty(): boolean {
    return this.ids.length === 0 && this.nextPollS === undefined;
  }

  /** Only before any op: `setNextPollS` applies before every op. */
  setNextPollS(seconds: number): void {
    if (this.ids.length) throw new Error("flush the ops first");
    this.nextPollS = seconds;
  }

  ingest(id: string, s: MotionSample, serverNow: number): void {
    this.ids.push(id);
    this.data.push(
      s.t,
      s.lat,
      s.lon,
      num(s.alt),
      num(s.gs),
      num(s.trk),
      num(s.vr),
      serverNow,
    );
  }

  remove(id: string): void {
    this.ids.push(id);
    for (let k = 0; k < STRIDE; k++) this.data.push(NaN);
  }

  /** The batch as message `seq`, and a fresh builder; undefined when empty. */
  take(seq: number): PollMessage | undefined {
    if (this.empty) return undefined;
    const msg: PollMessage = {
      type: "poll",
      seq,
      ids: this.ids,
      data: Float64Array.from(this.data),
      ...(this.nextPollS === undefined ? {} : { nextPollS: this.nextPollS }),
    };
    this.ids = [];
    this.data = [];
    this.nextPollS = undefined;
    return msg;
  }
}

/** What a poll batch is applied to: a MotionModel. */
export interface BatchTarget {
  setNextPollS(seconds: number): void;
  ingest(id: string, sample: MotionSample, serverNow: number): void;
  remove(id: string): void;
}

/** Replays `msg` on `model`, in call order. */
export function applyBatch(model: BatchTarget, msg: PollMessage): void {
  if (msg.nextPollS !== undefined) model.setNextPollS(msg.nextPollS);
  const d = msg.data;
  for (let k = 0; k < msg.ids.length; k++) {
    const o = k * STRIDE;
    if (Number.isNaN(d[o])) {
      model.remove(msg.ids[k]);
      continue;
    }
    model.ingest(
      msg.ids[k],
      {
        t: d[o],
        lat: d[o + 1],
        lon: d[o + 2],
        alt: opt(d[o + 3]),
        gs: opt(d[o + 4]),
        trk: opt(d[o + 5]),
        vr: opt(d[o + 6]),
      },
      d[o + 7],
    );
  }
}

/**
 * The worker's side of the slot table: what it has sent. `diff` lists the
 * slots whose id changed since the last frame, and moves the version on.
 */
export class SentIds {
  private readonly sent: (string | null)[] = [];
  version = 0;

  diff(
    ids: readonly (string | null)[],
    count: number,
  ): {
    from: number;
    to: number;
    changes: IdChange[];
  } {
    const changes: IdChange[] = [];
    for (let i = 0; i < count; i++) {
      const id = ids[i] ?? null;
      if (id === (this.sent[i] ?? null)) continue;
      this.sent[i] = id;
      changes.push([i, id]);
    }
    const from = this.version;
    if (changes.length) this.version++;
    return { from, to: this.version, changes };
  }
}

/**
 * The main thread's side of the slot table: id to slot, and slot to id (the
 * MotionFrame's `ids`). `apply` throws if a frame skips a version.
 */
export class SlotTable {
  readonly slots = new Map<string, { slot: number }>();
  readonly ids: (string | null)[] = [];
  version = 0;

  apply(msg: Pick<FrameMessage, "from" | "to" | "changes">): void {
    if (msg.from !== this.version)
      throw new Error(
        `slot table out of step: at version ${this.version}, frame from ${msg.from}`,
      );
    for (const [slot, id] of msg.changes) {
      const old = this.ids[slot] ?? null;
      if (old !== null && this.slots.get(old)?.slot === slot)
        this.slots.delete(old);
      this.ids[slot] = id;
      if (id !== null) this.slots.set(id, { slot });
    }
    this.version = msg.to;
  }
}

/**
 * Which aircraft the worker's model holds, as the main thread can know it
 * now: the slot table of the last frame, corrected by the ingests and
 * removals the worker has not acknowledged yet.
 */
export class Membership {
  private readonly added = new Map<string, number>();
  private readonly removed = new Map<string, number>();

  /** `id` was ingested (a usable sample) in batch `seq`. */
  add(id: string, seq: number): void {
    this.removed.delete(id);
    this.added.set(id, seq);
  }

  /** `id` was removed in batch `seq`. */
  remove(id: string, seq: number): void {
    this.added.delete(id);
    this.removed.set(id, seq);
  }

  /** A frame that applied every batch up to `ack` arrived. */
  acknowledge(ack: number): void {
    for (const m of [this.added, this.removed])
      for (const [id, seq] of m) if (seq <= ack) m.delete(id);
  }

  has(id: string, table: SlotTable): boolean {
    // The usual case, once per aircraft per frame: nothing pending.
    if (this.added.size === 0 && this.removed.size === 0)
      return table.slots.has(id);
    if (this.removed.has(id)) return false;
    return this.added.has(id) || table.slots.has(id);
  }
}
