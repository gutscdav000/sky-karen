// Flight search. Pure: no DOM. buildIndex runs once per flight list; each
// keystroke then scans short lowercase strings and returns at most
// SEARCH_LIMIT flights, so a live feed of ~9,000 aircraft stays fast.
import type { AircraftDetails, Flight } from "../../domain/flight.ts";

/** The most results the list shows. Above the simulator's flight count. */
export const SEARCH_LIMIT = 100;

export interface SearchEntry {
  flight: Flight;
  /** Lowercase search keys. */
  keys: string[];
}

function keysOf(f: Flight, details?: AircraftDetails): string[] {
  const keys = [
    f.callsign,
    f.route?.from.code,
    f.route?.to.code,
    f.route?.from.city,
    f.route?.to.city,
    f.meta?.airline,
  ];
  // Live flights: the address, the feed's airport codes, and loaded details.
  if (f.telemetry) {
    keys.push(f.icao24, f.meta?.from, f.meta?.to);
    const reg = details?.registration;
    if (reg) keys.push(reg, reg.replace(/[^A-Za-z0-9]/g, ""));
    const route = details?.route;
    if (route) keys.push(route.from.code, route.to.code);
  }
  return keys.flatMap((k) => (k ? [k.toLowerCase()] : []));
}

/** The search index of a flight list; `details` adds loaded registrations. */
export function buildIndex(
  flights: readonly Flight[],
  details?: (icao24: string) => AircraftDetails | undefined,
): SearchEntry[] {
  return flights.map((f) => ({
    flight: f,
    keys: keysOf(f, details?.(f.icao24)),
  }));
}

/**
 * Flights whose keys contain the query, ignoring case: exact key matches
 * first, then prefixes, then other matches, each in list order. An empty
 * query returns the first flights. At most `limit` results.
 */
export function findFlights(
  index: readonly SearchEntry[],
  query: string,
  limit = SEARCH_LIMIT,
): Flight[] {
  const q = query.trim().toLowerCase();
  if (!q) return index.slice(0, limit).map((e) => e.flight);
  const ranks: Flight[][] = [[], [], []];
  for (const { flight, keys } of index) {
    let rank = 3;
    for (const k of keys) {
      if (k === q) {
        rank = 0;
        break;
      }
      if (rank > 1 && k.startsWith(q)) rank = 1;
      else if (rank > 2 && k.includes(q)) rank = 2;
    }
    if (rank < 3 && ranks[rank].length < limit) ranks[rank].push(flight);
    if (ranks[0].length >= limit) break;
  }
  return ranks.flat().slice(0, limit);
}
