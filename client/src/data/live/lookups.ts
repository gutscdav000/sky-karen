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
// at a time, and waits on while the page is hidden.
import type { ApiError } from "../../api/client.ts";
import { retryWaitS, type PollerTiming, type Timer } from "./poller.ts";

/** The most requests for one lookup, the first included. */
export const LOOKUP_TRIES = 4;
/** The longest a lookup waits for its turn; if it takes longer, it fails now. */
export const MAX_WAIT_S = 30;

/** Whether the server refused the request because of a rate limit. */
export const rateLimited = (r: {
  kind: string;
}): r is ApiError & { status: 429 } =>
  r.kind === "error" && (r as ApiError).status === 429;

/** A lookup that waits for its turn. */
interface Waiting {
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
   * 429, with the seconds until a lookup can succeed.
   */
  async run<R extends { kind: string }>(
    kind: string,
    ask: () => Promise<R>,
  ): Promise<R | ApiError> {
    const id = Symbol(kind);
    this.newest.set(kind, id);
    this.waiting.get(kind)?.end(false);
    for (let tries = 1; ; tries++) {
      if (this.waitS() > 0 && !(await this.turn(kind, id)))
        return this.refusal();
      const result = await ask();
      if (!rateLimited(result)) {
        this.failures = 0;
        return result;
      }
      this.failures++;
      this.notBeforeS = Math.max(
        this.notBeforeS,
        this.now() + retryWaitS(this.failures, result.retryAfterS, this.timing),
      );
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

  private waitS(): number {
    return Math.max(0, this.notBeforeS - this.now());
  }

  /** Resolves when the wait is over: true to ask, false to give up. */
  private turn(kind: string, id: symbol): Promise<boolean> {
    // A newer lookup, or stop(), may have come during the request.
    if (this.newest.get(kind) !== id || this.waitS() > MAX_WAIT_S)
      return Promise.resolve(false);
    return new Promise((resolve) => {
      const waiting: Waiting = {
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
    waiting.handle = this.timer.set(
      () => waiting.end(true),
      this.waitS() * 1000,
    );
  }

  private refusal(): ApiError {
    return {
      kind: "error",
      status: 429,
      code: "rate_limited",
      message: "Too many requests from your network",
      retryAfterS: Math.max(1, Math.ceil(this.waitS())),
    };
  }
}
