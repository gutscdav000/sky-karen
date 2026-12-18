// Which aircraft the map shows and lets the user pick. Pure; no DOM.
import type { Flight } from "../../domain/flight.ts";
import type { Mode } from "../../domain/playback.ts";

/**
 * The aircraft to draw, label and pick: all of them, or in flight mode only
 * the tracked one. A view filter only: the list itself is never changed, so
 * the other aircraft keep updating and return when flight mode ends.
 */
export function visibleFlights(
  list: readonly Flight[],
  mode: Mode,
): readonly Flight[] {
  if (mode.kind !== "flight") return list;
  return list.filter((f) => f.icao24 === mode.icao24);
}
