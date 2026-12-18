// One aircraft's stored history (its trace), provider-neutral.

/** One leg (flight) of a trace, in columns: index i of every array is one point. */
export interface TraceLeg {
  /** Time of the first point, Unix seconds. */
  start: number;
  /** Time of the last point, Unix seconds. */
  end: number;
  /** True if the leg may still be in progress (only ever the last leg). */
  ongoing: boolean;
  /** Position times, Unix whole seconds, strictly increasing. */
  t: readonly number[];
  /** Latitude, degrees. */
  lat: readonly number[];
  /** Longitude, degrees. */
  lon: readonly number[];
  /** Barometric altitude, m; null when unknown (often on the ground). */
  alt: readonly (number | null)[];
  /** Ground speed, m/s; null when unknown. */
  gs: readonly (number | null)[];
  /** True track, degrees clockwise from north; null when unknown. */
  trk: readonly (number | null)[];
  /** True when the aircraft was on the ground. */
  gnd: readonly boolean[];
}

/** Why a trace is an old cached copy. */
export type TraceStaleReason = "budget" | "upstream";

export interface Trace {
  icao24: string;
  /** Server time of the response, Unix seconds. */
  serverTime: number;
  /** When the server received the trace from its provider, Unix seconds. */
  fetchedAt: number;
  /**
   * Set when the server could not refresh the trace and serves an old cached
   * copy, whose positions can be far behind: `budget` when the daily history
   * budget is spent, `upstream` when the history provider failed. Null when
   * the trace is fresh.
   */
  staleReason: TraceStaleReason | null;
  /** Data sources of the trace. */
  sources: readonly string[];
  /** Data sources the app must credit while it shows the trace. */
  attribution: readonly string[];
  /** Legs in time order, oldest first; never empty. */
  legs: readonly TraceLeg[];
}

/** The answer to a trace request. */
export type TraceResult =
  | { kind: "found"; trace: Trace }
  /** No stored positions for this aircraft. */
  | { kind: "none" }
  | {
      kind: "unavailable";
      /**
       * `budget`: the daily history budget is spent; `upstream`: the history
       * provider failed; `error`: any other failure (network, bad request).
       */
      reason: "budget" | "upstream" | "error";
      message: string;
      /** Seconds before a retry can succeed, if known. */
      retryAfterS?: number;
    };

/** Number of legs, points, and the time span of a trace. */
export function traceSummary(trace: Trace) {
  const legs = trace.legs;
  return {
    legs: legs.length,
    points: legs.reduce((n, leg) => n + leg.t.length, 0),
    start: legs[0].start,
    end: legs[legs.length - 1].end,
    ongoing: legs.some((leg) => leg.ongoing),
  };
}
