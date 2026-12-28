// Asks for the followed aircraft that the live feed does not hold, about every
// five minutes (F-21): GET /api/v1/followed. The live feed covers the others.
// No request goes out while the page is hidden, while the list is empty or
// before the live feed has answered once.
import type { FollowedResult } from "../../domain/source.ts";
import type { Timer } from "../../data/live/poller.ts";

/** Seconds between two requests for the same aircraft. */
export const REFRESH_S = 300;
/** After a failure, seconds: doubles up to the longest wait. */
const BACKOFF_S = { first: 60, longest: 900 };

export interface FollowPollerPorts {
  request(ids: readonly string[]): Promise<FollowedResult>;
  onFound(result: Extract<FollowedResult, { kind: "found" }>): void;
  timer: Timer;
  /** Client wall clock, seconds. */
  now(): number;
}

export class FollowPoller {
  /** When each followed aircraft was last in the feed or asked for. */
  private readonly freshS = new Map<string, number>();
  private away: readonly string[] = [];
  private failures = 0;
  private notBeforeS = 0;
  private intervalS = REFRESH_S;
  private handle: unknown;
  private busy = false;
  private paused = false;
  /** The server may hold a lease for this page. */
  private leased = false;

  constructor(private readonly ports: FollowPollerPorts) {}

  /**
   * After each change of the feed or the list: the followed aircraft the live
   * feed holds, and those it does not hold.
   */
  sync(inFeed: readonly string[], away: readonly string[]): void {
    const now = this.ports.now();
    for (const id of this.freshS.keys())
      if (!inFeed.includes(id) && !away.includes(id)) this.freshS.delete(id);
    for (const id of inFeed) this.freshS.set(id, now);
    this.away = away;
    if (!inFeed.length && !away.length) this.release();
    this.schedule();
  }

  /** The page is hidden: ask for nothing, and end the lease. */
  pause(): void {
    this.paused = true;
    this.cancel();
    this.release();
  }

  resume(): void {
    this.paused = false;
    this.schedule();
  }

  /** The page's session ends. */
  stop(): void {
    this.pause();
  }

  private cancel(): void {
    if (this.handle !== undefined) this.ports.timer.clear(this.handle);
    this.handle = undefined;
  }

  private release(): void {
    if (!this.leased) return;
    this.leased = false;
    // Without an answer the lease expires on the server.
    void this.ports.request([]);
  }

  private schedule(): void {
    this.cancel();
    if (this.paused || this.busy || !this.away.length) return;
    const dueS = Math.min(
      ...this.away.map((id) => (this.freshS.get(id) ?? 0) + this.intervalS),
    );
    const waitS = Math.max(dueS, this.notBeforeS) - this.ports.now();
    this.handle = this.ports.timer.set(
      () => void this.poll(),
      Math.max(0, waitS) * 1000,
    );
  }

  private async poll(): Promise<void> {
    this.handle = undefined;
    this.busy = this.leased = true;
    const asked = this.away;
    const result = await this.ports.request(asked);
    this.busy = false;
    const now = this.ports.now();
    if (result.kind === "found") {
      this.failures = 0;
      this.notBeforeS = 0;
      this.intervalS = Math.max(REFRESH_S, result.nextPollS);
      // Also one the server does not know: it is not asked for sooner.
      for (const id of asked) this.freshS.set(id, now);
      if (!this.paused) this.ports.onFound(result);
    } else if (result.kind === "unavailable") {
      const backoffS = Math.min(
        BACKOFF_S.longest,
        BACKOFF_S.first * 2 ** this.failures++,
      );
      this.notBeforeS = now + Math.max(backoffS, result.retryAfterS ?? 0);
    }
    if (this.paused) {
      // Hidden meanwhile: the request renewed the lease after its release.
      this.leased = true;
      this.release();
    }
    this.schedule();
  }
}
