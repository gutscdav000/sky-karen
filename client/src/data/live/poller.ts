// Polls GET /api/v1/live: one request at a time, the next one after the
// server's `next_poll_s`, with exponential backoff while requests fail.
import type { ApiClient, LiveResult } from "../../api/client.ts";
import type { LiveResponse } from "../../api/types.ts";
import type { BBox, Focus } from "../../domain/source.ts";

export interface PollerTiming {
  /** Wait after the first failure, seconds. Doubles with each failure. Default 2. */
  backoffBaseS: number;
  /** Longest wait after failures, seconds. Default 60. */
  backoffMaxS: number;
  /** Wait before the first 200 response tells the interval, seconds. Default 30. */
  initialPollS: number;
}

export const DEFAULT_POLLER_TIMING: Readonly<PollerTiming> = Object.freeze({
  backoffBaseS: 2,
  backoffMaxS: 60,
  initialPollS: 30,
});

/** Seconds to wait after `failures` failed requests in a row (1 or more). */
export function backoffS(failures: number, t: PollerTiming): number {
  return Math.min(t.backoffMaxS, t.backoffBaseS * 2 ** (failures - 1));
}

/** The `bbox` query value: w,s,e,n with two decimals, as the contract's pattern needs. */
export function formatBBox(b: BBox): string {
  return b.map((v) => v.toFixed(2)).join(",");
}

export type PollEvent =
  | { kind: "data"; body: LiveResponse; sentS: number; receivedS: number }
  | { kind: "not-modified" }
  | {
      kind: "failure";
      result: Extract<LiveResult, { kind: "error" | "network" }>;
      /** Seconds until the next attempt. */
      retryInS: number;
    };

export interface Timer {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const browserTimer: Timer = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export class LivePoller {
  /** The epoch to send as `since`, from the last applied response. */
  private since: number | undefined;
  private etag: string | undefined;
  private intervalS: number;
  private failures = 0;
  /** The focus of the last request; a different focus asks for a full snapshot. */
  private lastKey: string | undefined;
  private handle: unknown;
  private running = false;
  private readonly timing: PollerTiming;
  private readonly timer: Timer;
  private readonly now: () => number;

  constructor(
    private readonly client: ApiClient,
    private readonly focus: () => Focus,
    private readonly onEvent: (e: PollEvent) => void,
    options: {
      timing?: Partial<PollerTiming>;
      timer?: Timer;
      /** Wall clock in seconds. */
      now?: () => number;
    } = {},
  ) {
    this.timing = { ...DEFAULT_POLLER_TIMING, ...options.timing };
    this.intervalS = this.timing.initialPollS;
    this.timer = options.timer ?? browserTimer;
    this.now = options.now ?? (() => Date.now() / 1000);
  }

  /** Polls now, then keeps polling until stop(). */
  start(): void {
    if (this.running) return;
    this.running = true;
    void this.loop();
  }

  stop(): void {
    this.running = false;
    if (this.handle !== undefined) this.timer.clear(this.handle);
    this.handle = undefined;
  }

  private async loop(): Promise<void> {
    if (!this.running) return;
    const waitS = await this.pollOnce();
    if (!this.running) return;
    this.handle = this.timer.set(() => void this.loop(), waitS * 1000);
  }

  /** One request. Reports it to onEvent and returns the seconds until the next one. */
  async pollOnce(): Promise<number> {
    const focus = this.focus();
    const bbox = focus.bbox ? formatBBox(focus.bbox) : undefined;
    const key = `${bbox ?? "world"}|${focus.sel ?? ""}`;
    if (key !== this.lastKey) {
      // Another area or selection: a delta against the old one would be wrong.
      this.since = undefined;
      this.etag = undefined;
      this.lastKey = key;
    }
    const sentS = this.now();
    const result = await this.client.live({
      ...(bbox === undefined ? {} : { bbox }),
      ...(this.since === undefined ? {} : { since: this.since }),
      ...(focus.sel ? { sel: focus.sel } : {}),
      ...(this.etag === undefined ? {} : { etag: this.etag }),
    });
    switch (result.kind) {
      case "data":
        this.failures = 0;
        this.since = result.body.epoch;
        this.etag = result.etag ?? undefined;
        this.intervalS = result.body.next_poll_s;
        this.onEvent({
          kind: "data",
          body: result.body,
          sentS,
          receivedS: this.now(),
        });
        return this.intervalS;
      case "not-modified":
        this.failures = 0;
        this.onEvent({ kind: "not-modified" });
        return this.intervalS;
      default: {
        this.failures++;
        if (result.kind === "error" && result.status === 400) {
          // The server rejected the request; do not repeat a since or ETag.
          this.since = undefined;
          this.etag = undefined;
        }
        const retryInS = Math.max(
          backoffS(this.failures, this.timing),
          result.kind === "error" ? (result.retryAfterS ?? 0) : 0,
        );
        this.onEvent({ kind: "failure", result, retryInS });
        return retryInS;
      }
    }
  }
}
