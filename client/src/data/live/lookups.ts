// Retries of the one-shot aircraft requests (details and history) after the
// server answers 429. They share one limit on the server, so here they share
// one wait: while it runs, no lookup starts.
//
// Only a 429 is retried. The server refuses such a request before it asks any
// provider, so a retry costs nothing upstream. Any other failure goes to the
// caller, which shows it: a retry of those could spend the daily budget.
//
// A lookup that waits gives way to a newer one of its kind, so clicking
// through aircraft while limited ends in one request, for the last of them.
// It makes at most LOOKUP_TRIES requests, never waits longer than MAX_WAIT_S
// at a time, and waits on while the page is hidden. When its turn comes, it asks
// only if something still wants the answer: a closed selection costs nothing.
// A request without an answer is aborted after LOOKUP_TIMEOUT_S, and the
// lookup fails: it is not asked again, as it may have reached a provider. If
// the headers had come, they count: a 429 whose body stalls is still a 429.
import type { ApiError, NetworkFailure, OnHeaders } from "../../api/client.ts";
import {
  answerWithin,
  retryWaitS,
  type PollerTiming,
  type Timer,
} from "./poller.ts";

/** The most requests for one lookup, the first included. */
export const LOOKUP_TRIES = 4;
/** The longest a lookup waits for its turn; if it takes longer, it fails now. */
export const MAX_WAIT_S = 30;
/**
 * Give up on one request without an answer after this long. More than the 30 s
 * the server waits for ADSB.lol, so its own answer comes first.
 */
export const LOOKUP_TIMEOUT_S = 35;

/**
 * What the page says after a 429. It does not say whose requests were too
 * many: the server limits each network, and also all visitors together.
 */
export const RATE_LIMITED_TEXT = "The server limits requests right now";

/** Whether the server refused the request because of a rate limit. */
export const rateLimited = (r: {
  kind: string;
}): r is ApiError & { status: 429 } =>
  r.kind === "error" && (r as ApiError).status === 429;

/** A lookup that waits for its turn. */
interface Waiting {
  /** Whether something still wants the answer. */
  wanted: () => boolean;
  /** Ends the wait: true to ask now, false to give up. */
  end: (ask: boolean) => void;
  handle?: unknown;
}

export class Lookups {
  /** 429 answers in a row, over all lookups. */
  private failures = 0;
  /** No lookup before this second. */
  private notBeforeS = 0;
  private hidden = false;
  /** The newest lookup of each kind: only that one may wait. */
  private readonly newest = new Map<string, symbol>();
  private readonly waiting = new Map<string, Waiting>();

  constructor(
    private readonly timing: PollerTiming,
    private readonly timer: Timer,
    /** Wall clock in seconds. */
    private readonly now: () => number,
  ) {}

  /**
   * The answer to `ask`, asked again after each 429. If it gives up, the last
   * 429, with the seconds until a lookup can succeed. `wanted` is read when a
   * wait ends: if it is false, the lookup gives up instead of asking. `ask`
   * passes its signal and its `onHeaders` to the request.
   */
  async run<R extends { kind: string }>(
    kind: string,
    ask: (signal: AbortSignal, onHeaders: OnHeaders) => Promise<R>,
    wanted: () => boolean = () => true,
  ): Promise<R | ApiError | NetworkFailure> {
    const id = Symbol(kind);
    this.newest.set(kind, id);
    this.waiting.get(kind)?.end(false);
    for (let tries = 1; ; tries++) {
      if (this.waitS() > 0 && !(await this.turn(kind, id, wanted)))
        return this.refusal();
      const result = await answerWithin(
        LOOKUP_TIMEOUT_S,
        this.timer,
        this.now,
        (signal, onHeaders) =>
          ask(signal, (headers) => {
            // Other lookups wait from now on, not only once the body is read.
            if (rateLimited(headers)) this.holdFor(headers.retryAfterS ?? 0);
            onHeaders(headers);
          }),
      );
      if (!rateLimited(result)) {
        this.failures = 0;
        return result;
      }
      this.failures++;
      this.holdFor(retryWaitS(this.failures, result.retryAfterS, this.timing));
      if (tries === LOOKUP_TRIES) return this.refusal();
    }
  }

  /** The page is hidden: no waiting lookup asks until `show()`. */
  hide(): void {
    this.hidden = true;
    for (const w of this.waiting.values()) this.timer.clear(w.handle);
  }

  /** The page is visible again: lookups ask when their wait ends. */
  show(): void {
    if (!this.hidden) return;
    this.hidden = false;
    for (const w of this.waiting.values()) this.schedule(w);
  }

  /** Gives up every lookup that waits, or would wait after its answer. */
  stop(): void {
    this.newest.clear();
    for (const w of [...this.waiting.values()]) w.end(false);
  }

  /** No lookup for the next `waitS` seconds, or longer if that is so already. */
  private holdFor(waitS: number): void {
    this.notBeforeS = Math.max(this.notBeforeS, this.now() + waitS);
  }

  private waitS(): number {
    return Math.max(0, this.notBeforeS - this.now());
  }

  /** Resolves when the wait is over: true to ask, false to give up. */
  private turn(
    kind: string,
    id: symbol,
    wanted: () => boolean,
  ): Promise<boolean> {
    // A newer lookup, or stop(), may have come during the request.
    if (this.newest.get(kind) !== id) return Promise.resolve(false);
    return new Promise((resolve) => {
      const waiting: Waiting = {
        wanted,
        end: (ask) => {
          this.timer.clear(waiting.handle);
          this.waiting.delete(kind);
          resolve(ask);
        },
      };
      this.waiting.set(kind, waiting);
      if (!this.hidden) this.schedule(waiting);
    });
  }

  private schedule(waiting: Waiting): void {
    const waitS = this.waitS();
    if (waitS > MAX_WAIT_S) return waiting.end(false);
    waiting.handle = this.timer.set(() => {
      if (!waiting.wanted()) waiting.end(false);
      // Another lookup's 429 can have made the shared wait longer meanwhile.
      else if (this.waitS() > 0) this.schedule(waiting);
      else waiting.end(true);
    }, waitS * 1000);
  }

  private refusal(): ApiError {
    return {
      kind: "error",
      status: 429,
      code: "rate_limited",
      message: RATE_LIMITED_TEXT,
      retryAfterS: Math.max(1, Math.ceil(this.waitS())),
    };
  }
}
