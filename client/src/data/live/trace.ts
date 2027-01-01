// Aircraft history from GET /api/v1/aircraft/{icao24}/trace. Not cached here:
// the server keeps each trace for about 5 minutes, so repeats cost nothing.
import type { ApiClient } from "../../api/client.ts";
import type { TraceResponse } from "../../api/types.ts";
import type { Trace, TraceResult } from "../../domain/trace.ts";

const STALE_REASONS = {
  fresh: null,
  budget_exhausted: "budget",
  upstream_unavailable: "upstream",
} as const;

/** Provider-neutral trace of a contract body. */
export function toTrace(body: TraceResponse): Trace {
  return {
    icao24: body.icao24,
    serverTime: body.server_time,
    fetchedAt: body.fetched_at,
    staleReason: STALE_REASONS[body.stale_reason ?? "fresh"],
    sources: body.sources,
    attribution: body.attribution,
    legs: body.legs.map((leg) => ({
      start: leg.start,
      end: leg.end,
      ongoing: leg.ongoing,
      t: leg.t,
      lat: leg.lat,
      lon: leg.lon,
      alt: leg.alt,
      gs: leg.gs,
      trk: leg.trk,
      gnd: leg.gnd.map((g) => g === 1),
    })),
  };
}

/** Request one trace and map every answer to a TraceResult. */
export async function loadTrace(
  client: Pick<ApiClient, "trace">,
  icao24: string,
): Promise<TraceResult> {
  const r = await client.trace(icao24);
  if (r.kind === "data") return { kind: "found", trace: toTrace(r.body) };
  if (r.kind === "network")
    return {
      kind: "unavailable",
      reason: "error",
      message: `Network error: ${r.message}`,
      ...(r.retryAfterS === undefined ? {} : { retryAfterS: r.retryAfterS }),
    };
  if (r.code === "not_found") return { kind: "none" };
  const reason =
    r.code === "budget_exhausted"
      ? "budget"
      : r.code === "upstream_unavailable"
        ? "upstream"
        : "error";
  return {
    kind: "unavailable",
    reason,
    message: r.message,
    ...(r.retryAfterS === undefined ? {} : { retryAfterS: r.retryAfterS }),
  };
}
