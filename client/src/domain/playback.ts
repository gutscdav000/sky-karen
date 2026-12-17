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
 * How the clock may move. Real data has no 24 h scrub, ever.
 * Later real-data modes, not built yet:
 *   { kind: "recent"; windowS: number }  // windowS <= 3600
 *   { kind: "flight"; icao24: string }   // one aircraft's history
 */
export type Mode = SimMode | LiveMode;

export type ModeAction =
  { type: "speed" } | { type: "simulate" } | { type: "live" };

/** The starting mode: scrub and speed only for a source that can do both. */
export function modeFor(c: SourceCapabilities): Mode {
  return c.seek && c.speed ? { kind: "sim", speed: 1 } : { kind: "live" };
}

/** True if the mode shows the day slider, the speed button and restart. */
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
