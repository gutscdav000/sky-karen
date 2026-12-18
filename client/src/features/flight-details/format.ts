// Text for the flight details card. Pure: every function accepts a missing or
// invalid value and returns DASH instead of throwing.
import type { MotionState, Route } from "../../domain/flight.ts";

/** Shown for any value the feed does not report. */
export const DASH = "—";

const ok = (n: number | undefined): n is number =>
  n !== undefined && Number.isFinite(n);
const grouped = (n: number) => Math.round(n).toLocaleString("en-US");

/** Feet, grouped, for example `35,000`. */
export function altitudeFt(ft: number | undefined): string {
  return ok(ft) ? grouped(ft) : DASH;
}

/** The flight level, hundreds of feet in three digits, for example `FL350`. */
export function flightLevel(ft: number | undefined): string {
  if (!ok(ft)) return DASH;
  return "FL" + String(Math.max(0, Math.round(ft / 100))).padStart(3, "0");
}

/** Knots, whole. */
export function knots(kt: number | undefined): string {
  return ok(kt) ? String(Math.round(kt)) : DASH;
}

/** Feet per minute to the nearest 50, signed: `+1,550`, `−800`, `0`. */
export function verticalRate(fpm: number | undefined): string {
  if (!ok(fpm)) return DASH;
  const r = Math.round(fpm / 50) * 50;
  if (r === 0) return "0";
  return (r > 0 ? "+" : "−") + grouped(Math.abs(r));
}

const MOTION: Record<MotionState, string> = {
  interpolated: "Tracked",
  predicted: "Predicted",
  stale: "Stale",
};

/** The motion state for people: Tracked, Predicted or Stale. */
export function motionLabel(state: MotionState | undefined): string {
  return state ? MOTION[state] : DASH;
}

/** Trimmed text, or DASH when it is missing or blank. */
export function text(s: string | null | undefined): string {
  return s?.trim() || DASH;
}

/** Data sources joined for an attribution line. */
export function sourcesLine(sources: readonly string[]): string {
  return sources.length ? sources.join(" · ") : DASH;
}

/** `FRA → MAD`, or empty when the route is unknown. */
export function routeCodes(route: Route | null | undefined): string {
  return route ? `${route.from.code} → ${route.to.code}` : "";
}

/**
 * The altitude and speed on the bottom sheet's peek line, for example
 * `FL350 · 450 kt`. A part the feed does not report is left out; on the
 * ground without an altitude, the altitude part reads `Ground`.
 */
export function peekStats(
  ft: number | undefined,
  kt: number | undefined,
  onGround = false,
): string {
  const parts = [
    onGround && !ok(ft) ? "Ground" : ok(ft) ? flightLevel(ft) : "",
    ok(kt) ? `${knots(kt)} kt` : "",
  ];
  return parts.filter(Boolean).join(" · ");
}
