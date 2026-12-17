import { DEFAULT_MOTION_CONFIG, type MotionConfig } from "./config.ts";

type ClockConfig = Pick<
  MotionConfig,
  "clockAlpha" | "clockResetS" | "clockMaxSlew"
>;

/**
 * Estimates the server clock from the client clock. Each response's `server_time` gives a raw
 * offset; an exponential average smooths it, and the applied offset slews towards that
 * estimate at most `clockMaxSlew` s/s, so the draw time never jumps. All times are seconds.
 */
export class ClockOffset {
  private target: number | null = null;
  private applied = 0;
  private lastClient: number | null = null;

  constructor(private readonly config: ClockConfig = DEFAULT_MOTION_CONFIG) {}

  /** The smoothed offset (server minus client), or 0 before the first observation. */
  get offset(): number {
    return this.target ?? 0;
  }

  /**
   * Records a response. `clientSent`, when known, puts the server time at the request midpoint.
   */
  observe(
    serverTime: number,
    clientReceived: number,
    clientSent?: number,
  ): void {
    const client =
      clientSent === undefined
        ? clientReceived
        : (clientSent + clientReceived) / 2;
    const raw = serverTime - client;
    if (
      this.target === null ||
      Math.abs(raw - this.target) > this.config.clockResetS
    ) {
      this.target = raw;
      this.applied = raw;
      this.lastClient = clientReceived;
      return;
    }
    this.target += this.config.clockAlpha * (raw - this.target);
  }

  /** Server time at clientNow with the offset applied so far; changes nothing. */
  peek(clientNow: number): number {
    return clientNow + (this.target === null ? 0 : this.applied);
  }

  /** Server time now. Call once per frame with a non-decreasing client time. */
  serverNow(clientNow: number): number {
    if (this.target === null) return clientNow;
    const dt =
      this.lastClient === null ? 0 : Math.max(0, clientNow - this.lastClient);
    this.lastClient = clientNow;
    const step = this.config.clockMaxSlew * dt;
    const gap = this.target - this.applied;
    this.applied += Math.max(-step, Math.min(step, gap));
    return clientNow + this.applied;
  }
}
