// Aircraft on the ground (F-21): the height they are drawn at, and what their
// label says. Pure.
import type { Position } from "./flight.ts";

/**
 * The height an aircraft is drawn at, in feet above the surface of the globe:
 * its altitude, brought down to 0 as `surface` goes to 1, and never below 0.
 */
export const drawnAltitude = (
  p: Pick<Position, "altitude" | "surface">,
): number => Math.max(0, p.altitude) * (1 - (p.surface ?? 0));

/** Knots. Below: parked, or position noise. Above: the runway. */
const TAXI_KT = { min: 4, max: 40 };

/**
 * `Taxiing` when a current report on the ground has a plausible taxi speed
 * (knots), else `Ground`.
 */
export function groundLabel(report: {
  speed?: number;
  stale?: boolean;
}): "Taxiing" | "Ground" {
  const { speed, stale } = report;
  return !stale &&
    speed !== undefined &&
    speed >= TAXI_KT.min &&
    speed <= TAXI_KT.max
    ? "Taxiing"
    : "Ground";
}
