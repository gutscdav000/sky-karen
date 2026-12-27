// Text for the statistics dashboard (F-24). Pure.
import type { BBox } from "../../domain/source.ts";
import type { Known } from "../../domain/stats.ts";

export const number = (n: number): string =>
  Math.round(n).toLocaleString("en-US");

/** `14:32:05`, UTC. */
export const clockText = (t: number): string =>
  new Date(t * 1000).toISOString().slice(11, 19);

/** `35 s old`, `4 min old`, `2 h old`. */
export function ageText(seconds: number): string {
  const s = Math.max(0, seconds);
  if (s < 90) return `${Math.round(s)} s old`;
  if (s < 5400) return `${Math.round(s / 60)} min old`;
  return `${Math.round(s / 3600)} h old`;
}

/** `47.0°N to 53.0°N, 5.0°E to 12.0°E`. */
export function boxText([west, south, east, north]: BBox): string {
  const degrees = (v: number, plus: string, minus: string) =>
    `${Math.abs(v).toFixed(1)}°${v < 0 ? minus : plus}`;
  const lat = [south, north].map((v) => degrees(v, "N", "S")).join(" to ");
  const lon = [west, east].map((v) => degrees(v, "E", "W")).join(" to ");
  return `${lat}, ${lon}`;
}

/** `Operator known for 4 of 5 aircraft (80%); 1 unknown.` */
export function coverageText(
  what: string,
  { known, unknown }: Known,
  of = "aircraft",
): string {
  const total = known + unknown;
  if (!total) return `${what}: no aircraft.`;
  // Rounded down: 100% means every aircraft.
  const percent = Math.floor((known / total) * 100);
  return `${what} known for ${number(known)} of ${number(total)} ${of} (${percent}%); ${number(unknown)} unknown.`;
}

/** What an empty list of emergencies means, by how many squawks are known. */
export const noEmergencyText = ({ known }: Known): string =>
  known
    ? "None reported: no aircraft with a known squawk sends 7500, 7600 or 7700."
    : "No squawks are available, so emergencies are unknown.";
