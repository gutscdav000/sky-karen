// Polls GET /api/v1/live: one request at a time, the next one after the
// server's `next_poll_s`, with exponential backoff while requests fail.
//
// While the data is behind (the server says `stale`, or the newest position
// is older than one poll interval), the next request comes soon instead: 2 s,
// then doubling up to `next_poll_s`. After idle time the server fetches new
// data as soon as a viewer asks, so waiting a whole interval would leave the
// page on old data. A `Retry-After` header is never undercut.
//
// When the view moves to another area, `refresh()` polls soon, once the
// camera has settled, instead of at the next scheduled poll (B-2).
//
// When the page is back after a pause, `snapshot()` asks for a full snapshot
// at once instead of a delta at the next scheduled poll (B-4).
//
// While the page is hidden, between `hide()` and `show()`, no request starts
// (F-25). A request under way may finish, but nothing is scheduled after it.
// `show()` polls at once, or when a backoff or `Retry-After` ends; if a
// request from before the hide is still under way, right after it.
//
// A full server (`at_capacity`) is asked again after `Retry-After` or the
// backoff, plus a random part of up to half of it: at most 90 s. The jitter
// keeps pages that were rejected together from coming back together.
//
// A poll that arrives after its page gave the session back (`session_released`)
// is no failure: the next one names the page's new session.
//
// Nothing ends the loop but `stop()` (B-6): a request without an answer is
// aborted after `requestTimeoutS`, and an `onEvent` that throws counts as a
// failed poll. Both wait out the backoff, then poll again.
import type { LiveApi, LiveRequest, LiveResult } from "../../api/client.ts";
import type { LiveResponse } from "../../api/types.ts";
import type { BBox, Focus } from "../../domain/source.ts";

export interface PollerTiming {
  /** Wait after the first failure, seconds. Doubles with each failure. Default 2. */
  backoffBaseS: number;
  /** Longest wait after failures, seconds. Default 60. */
  backoffMaxS: number;
  /** Wait before the first 200 response tells the interval, seconds. Default 30. */
  initialPollS: number;
  /**
   * Wait after a response whose data is behind, seconds. Doubles while the
   * data stays behind, up to the poll interval. Default 2.
   */
  catchUpS: number;
  /**
   * After `refresh()`, wait this long for the view to settle, seconds. Each
   * `refresh()` starts the wait again. Default 0.4.
   */
  refreshDebounceS: number;
  /** Give up on a request without an answer after this long, seconds. Default 15. */
  requestTimeoutS: number;
  /** A number from 0 to 1 for the jitter of capacity retries. Default Math.random. */
  random: () => number;
}

/** The longest random part of a capacity retry, as a share of its wait. */
const CAPACITY_JITTER = 0.5;

export const DEFAULT_POLLER_TIMING: Readonly<PollerTiming> = Object.freeze({
  backoffBaseS: 2,
  backoffMaxS: 60,
  initialPollS: 30,
  catchUpS: 2,
  refreshDebounceS: 0.4,
  requestTimeoutS: 15,
  random: Math.random,
});

/** Seconds to wait after `failures` failed requests in a row (1 or more). */
export function backoffS(failures: number, t: PollerTiming): number {
  return Math.min(t.backoffMaxS, t.backoffBaseS * 2 ** (failures - 1));
}

/** The `bbox` query value: w,s,e,n with two decimals, as the contract's pattern needs. */
export function formatBBox(b: BBox): string {
  return b.map((v) => v.toFixed(2)).join(",");
}

/** The area a `bbox` query value asks for: `formatBBox` read back. */
function parseBBox(sent: string): BBox {
  return sent.split(",").map(Number) as unknown as BBox;
}

/** Why a poll failed. Status 0 with code `unknown`: `onEvent` threw. */
export type PollFailure = Extract<LiveResult, { kind: "error" | "network" }>;

/** The server is full: no failure, and no rate limit. */
export const atCapacity = (r: PollFailure): boolean =>
  r.kind === "error" && r.code === "at_capacity";

/** The request's session was given back before the server saw the request. */
export const sessionReleased = (r: { kind: string; code?: string }): boolean =>
  r.code === "session_released";

export type PollEvent =
  | {
      kind: "data";
      body: LiveResponse;
      /** The area asked for, rounded as sent; null for the whole world. */
      bbox?: BBox | null;
      sentS: number;
      receivedS: number;
    }
  | { kind: "not-modified" }
  | {
      kind: "failure";
      result: PollFailure;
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
  /** Responses in a row whose data was behind. */
  private behind = 0;
  /** The newest position time (`t`) of the data applied so far. */
  private newestT: number | undefined;
  /** The focus of the last request; a different focus asks for a full snapshot. */
  private lastKey: string | undefined;
  private handle: unknown;
  private running = false;
  /** The page is hidden: no request starts until `show()`. */
  private hidden = false;
  /** A request is under way. */
  private inFlight = false;
  /** `refresh()` was called during the request under way. */
  private refreshPending = false;
  /** `show()` was called during the request under way, which is from before the hide. */
  private shownPending = false;
  /** `snapshot()` was called: the next request sends no `since` and no ETag. */
  private wantFull = false;
  /** Wall-clock second of the poll the last response scheduled. */
  private dueS = 0;
  /** No request before this wall-clock second: backoff or `Retry-After`. */
  private notBeforeS = 0;
  private readonly timing: PollerTiming;
  private readonly timer: Timer;
  private readonly now: () => number;

  constructor(
    private readonly client: LiveApi,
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

  /** Polls now, then keeps polling until stop(). While hidden, waits for show(). */
  start(): void {
    if (this.running) return;
    this.running = true;
    if (!this.hidden) void this.loop();
  }

  stop(): void {
    this.running = false;
    this.cancel();
  }

  /** The page is hidden: start no request until `show()` (F-25). */
  hide(): void {
    this.hidden = true;
    this.cancel();
  }

  /**
   * The page is visible again: poll at once, or when a backoff or
   * `Retry-After` ends. A request under way is followed by that poll: it
   * named the session given back at the hide, so it holds no slot for the
   * page now. Does nothing if the page was not hidden.
   */
  show(): void {
    if (!this.hidden) return;
    this.hidden = false;
    if (this.inFlight) this.shownPending = true;
    if (!this.running || this.inFlight) return;
    this.schedule(Math.max(0, this.notBeforeS - this.now()));
  }

  private cancel(): void {
    if (this.handle !== undefined) this.timer.clear(this.handle);
    this.handle = undefined;
  }

  /**
   * The view changed: poll soon instead of at the next scheduled poll. The
   * poll waits `refreshDebounceS` after the last call, so a camera move
   * polls once, after it ends. It never comes later than the scheduled poll,
   * and never before a backoff or `Retry-After` ends.
   */
  refresh(): void {
    if (!this.running || this.hidden) return;
    if (this.inFlight) {
      this.refreshPending = true;
      return;
    }
    const nowS = this.now();
    const atS = Math.max(
      this.notBeforeS,
      Math.min(this.dueS, nowS + this.timing.refreshDebounceS),
    );
    this.schedule(atS - nowS);
  }

  /**
   * The data is too old to continue from, for example after the device
   * slept: ask for a full snapshot now, not for a delta at the next
   * scheduled poll. A request under way is followed by the snapshot
   * request. It never comes before a backoff or `Retry-After` ends.
   */
  snapshot(): void {
    if (!this.running) return;
    this.wantFull = true;
    // Hidden: `show()` polls at once. In flight: `loop()` follows it up.
    if (this.hidden || this.inFlight) return;
    this.schedule(Math.max(0, this.notBeforeS - this.now()));
  }

  private schedule(waitS: number): void {
    if (this.handle !== undefined) this.timer.clear(this.handle);
    this.handle = this.timer.set(() => void this.loop(), waitS * 1000);
  }

  private async loop(): Promise<void> {
    if (!this.running || this.hidden) return;
    this.handle = undefined;
    this.inFlight = true;
    this.refreshPending = false;
    this.shownPending = false;
    let waitS: number;
    try {
      waitS = await this.pollOnce();
    } catch (e) {
      waitS = this.recover(e);
    } finally {
      this.inFlight = false;
    }
    if (!this.running) return;
    this.dueS = this.now() + waitS;
    if (this.hidden) {
      // `show()` polls at once; a refresh is not needed before that.
      this.refreshPending = false;
      return;
    }
    this.schedule(waitS);
    if (this.wantFull || this.shownPending) {
      // `snapshot()` was asked during the request, hidden or not, or the page
      // was hidden and shown: the next poll follows at once, or when a
      // backoff or `Retry-After` ends.
      this.refreshPending = false;
      this.schedule(Math.max(0, this.notBeforeS - this.now()));
    } else if (this.refreshPending) {
      this.refreshPending = false;
      this.refresh();
    }
  }

  /**
   * `pollOnce()` threw, so `onEvent` did: its response was not applied, or
   * only in part. Counts as a failed poll; the next one asks for a full
   * snapshot. Returns the seconds until then.
   */
  private recover(thrown: unknown): number {
    this.lastKey = undefined;
    const message = String((thrown as Error)?.message ?? thrown);
    try {
      return this.failed({
        kind: "error",
        status: 0,
        code: "unknown",
        message,
      });
    } catch {
      // The failure could not be reported either; `failed` has counted it.
      return backoffS(this.failures, this.timing);
    }
  }

  /** Counts a failed poll, reports it and returns the seconds until the next one. */
  private failed(result: PollFailure): number {
    this.failures++;
    this.behind = 0;
    let retryInS = Math.max(
      backoffS(this.failures, this.timing),
      result.kind === "error" ? (result.retryAfterS ?? 0) : 0,
    );
    if (atCapacity(result))
      retryInS *= 1 + CAPACITY_JITTER * this.timing.random();
    this.notBeforeS = this.now() + retryInS;
    this.onEvent({ kind: "failure", result, retryInS });
    return retryInS;
  }

  /** `client.live`, given up and aborted after `requestTimeoutS`. */
  private async request(request: LiveRequest): Promise<LiveResult> {
    const abort = new AbortController();
    const timeoutS = this.timing.requestTimeoutS;
    let handle: unknown;
    const timeout = new Promise<LiveResult>((resolve) => {
      handle = this.timer.set(() => {
        abort.abort();
        resolve({ kind: "network", message: `no answer after ${timeoutS} s` });
      }, timeoutS * 1000);
    });
    try {
      // The race also ends a request whose fetch ignores the signal.
      return await Promise.race([
        this.client.live({ ...request, signal: abort.signal }),
        timeout,
      ]);
    } finally {
      this.timer.clear(handle);
    }
  }

  /** One request. Reports it to onEvent and returns the seconds until the next one. */
  async pollOnce(): Promise<number> {
    const focus = this.focus();
    const bbox = focus.bbox ? formatBBox(focus.bbox) : undefined;
    const key = `${bbox ?? "world"}|${focus.sel ?? ""}`;
    if (key !== this.lastKey || this.wantFull) {
      // Another area or selection: a delta against the old one would be wrong.
      // Or `snapshot()` asked for all of it.
      this.wantFull = false;
      this.since = undefined;
      this.etag = undefined;
      this.newestT = undefined;
      this.lastKey = key;
    }
    const sentS = this.now();
    const result = await this.request({
      ...(bbox === undefined ? {} : { bbox }),
      ...(this.since === undefined ? {} : { since: this.since }),
      ...(focus.sel ? { sel: focus.sel } : {}),
      ...(this.etag === undefined ? {} : { etag: this.etag }),
    });
    switch (result.kind) {
      case "data": {
        const body = result.body;
        this.since = body.epoch;
        this.etag = result.etag ?? undefined;
        this.intervalS = body.next_poll_s;
        const newest = maxOf(body.upd.t);
        this.newestT = body.full
          ? newest
          : newest === undefined
            ? this.newestT
            : Math.max(this.newestT ?? newest, newest);
        const behind =
          body.status === "stale" ||
          (this.newestT !== undefined &&
            body.server_time - this.newestT > this.intervalS);
        this.onEvent({
          kind: "data",
          body,
          bbox: bbox === undefined ? null : parseBBox(bbox),
          sentS,
          receivedS: this.now(),
        });
        // Only now: a response that could not be applied is a failure too.
        this.failures = 0;
        return this.nextWaitS(behind, result.retryAfterS);
      }
      case "not-modified":
        this.onEvent({ kind: "not-modified" });
        this.failures = 0;
        // Same epoch and status: still as far behind as before, or not.
        return this.nextWaitS(this.behind > 0, result.retryAfterS);
      default:
        // `show()` asks at once; the wait is for a page that was not hidden.
        if (sessionReleased(result)) return this.timing.backoffBaseS;
        if (result.kind === "error" && result.status === 400) {
          // The server rejected the request; do not repeat a since or ETag.
          this.since = undefined;
          this.etag = undefined;
        }
        return this.failed(result);
    }
  }

  /** Seconds until the next request after a 200 or 304. */
  private nextWaitS(behind: boolean, retryAfterS: number | undefined): number {
    this.notBeforeS = retryAfterS === undefined ? 0 : this.now() + retryAfterS;
    if (!behind) {
      this.behind = 0;
      return retryAfterS ?? this.intervalS;
    }
    this.behind++;
    const soonS = Math.min(
      this.intervalS,
      this.timing.catchUpS * 2 ** (this.behind - 1),
    );
    return Math.max(soonS, retryAfterS ?? 0);
  }
}

/** The largest value, or undefined for an empty list. */
function maxOf(values: readonly number[]): number | undefined {
  let max: number | undefined;
  for (const v of values) if (max === undefined || v > max) max = v;
  return max;
}
