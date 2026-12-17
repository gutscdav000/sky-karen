import type { SourceCapabilities } from "./source.ts";
export const clock = (t: number) =>
  new Date(t * 1000).toISOString().slice(11, 19);
export const start = 14 * 3600 + 32 * 60;
export function advance(time: number, elapsed: number, speed: number) {
  return (time + Math.min(1, elapsed) * speed) % 86400;
}
export function nextSpeed(speed: number) {
  return ({ 1: 10, 10: 60, 60: 600, 600: 1 } as Record<number, number>)[speed];
}

/** The simulator: a repeating UTC day that the user can scrub and speed up. */
export interface SimMode {
  kind: "sim";
  speed: number;
}
/** Real data at the live edge, drawn a fixed render delay behind real time. */
export interface LiveMode {
  kind: "live";
}
/**
 * One aircraft's stored history (its trace), entered from live data. The
 * clock still follows live time: scrubbing the trace comes later, and will
 * live in this mode (see `scrubs`).
 */
export interface FlightMode {
  kind: "flight";
  /** ICAO 24-bit address of the tracked aircraft. */
  icao24: string;
}
/**
 * How the clock may move. Real data has no 24 h scrub, ever.
 * A later real-data mode, not built yet:
 *   { kind: "recent"; windowS: number }  // windowS <= 3600
 */
export type Mode = SimMode | LiveMode | FlightMode;

export type ModeAction =
  | { type: "speed" }
  | { type: "simulate" }
  | { type: "live" }
  /** Track one aircraft's history. Only live mode can enter flight mode. */
  | { type: "track"; icao24: string }
  /** Leave flight mode, back to live. */
  | { type: "untrack" };

/** The starting mode: scrub and speed only for a source that can do both. */
export function modeFor(c: SourceCapabilities): Mode {
  return c.seek && c.speed ? { kind: "sim", speed: 1 } : { kind: "live" };
}

/**
 * True if the mode shows the day slider, the speed button and restart.
 * Flight mode does not scrub yet; scrubbing a trace will extend this guard.
 */
export function scrubs(mode: Mode): mode is SimMode {
  return mode.kind === "sim";
}

/** Apply one action. A source that cannot seek and speed stays live. */
export function reduceMode(
  mode: Mode,
  c: SourceCapabilities,
  action: ModeAction,
): Mode {
  switch (action.type) {
    case "speed":
      return scrubs(mode) ? { ...mode, speed: nextSpeed(mode.speed) } : mode;
    case "simulate":
      return scrubs(mode) ? mode : modeFor(c);
    case "live":
      return { kind: "live" };
    case "track":
      return mode.kind === "live"
        ? { kind: "flight", icao24: action.icao24 }
        : mode;
    case "untrack":
      return mode.kind === "flight" ? { kind: "live" } : mode;
  }
}

/** Timings for drawing live data; every value is configurable. */
export interface LiveTiming {
  /** Seconds between polls of the live feed. */
  pollS: number;
  /** Extra seconds of delay so the next poll arrives before it is needed. */
  marginS: number;
}
export const defaultLiveTiming: LiveTiming = { pollS: 30, marginS: 5 };
/** How far behind real time live aircraft are drawn, in seconds. */
export function liveDelayS(t: LiveTiming) {
  return t.pollS + t.marginS;
}
