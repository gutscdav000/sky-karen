// Static aircraft details from GET /api/v1/aircraft/{icao24}, cached for the
// session: each address is fetched at most once while answers are kept.
import type { ApiClient } from "../../api/client.ts";
import type { AircraftResponse } from "../../api/types.ts";
import type {
  AircraftDetails,
  Airport,
  DetailsResult,
} from "../../domain/flight.ts";

type ApiAirport = NonNullable<AircraftResponse["route"]>["from"];

function airport(a: ApiAirport): Airport {
  return {
    code: a.iata ?? a.icao,
    city: a.name ?? a.icao,
    point: [a.lon, a.lat],
  };
}

/** Provider-neutral details of a contract body; unknown fields are left out. */
export function toDetails(body: AircraftResponse): AircraftDetails {
  const d: AircraftDetails = {
    route: body.route
      ? { from: airport(body.route.from), to: airport(body.route.to) }
      : null,
    sources: body.sources,
  };
  if (body.reg) d.registration = body.reg;
  if (body.type_code) d.typeCode = body.type_code;
  if (body.type_name) d.typeName = body.type_name;
  if (body.operator) d.operator = body.operator;
  return d;
}

/**
 * Details lookups for one session. Found aircraft and 404s are kept; failures
 * are not, so the next request for that address tries again.
 */
export class AircraftDetailsCache {
  private readonly results = new Map<string, Promise<DetailsResult>>();
  private readonly found = new Map<string, AircraftDetails>();
  constructor(private readonly client: ApiClient) {}

  get(icao24: string): Promise<DetailsResult> {
    let result = this.results.get(icao24);
    if (!result) {
      result = this.load(icao24);
      this.results.set(icao24, result);
    }
    return result;
  }

  /** Details already found, without a request. */
  loaded(icao24: string): AircraftDetails | undefined {
    return this.found.get(icao24);
  }

  private async load(icao24: string): Promise<DetailsResult> {
    const r = await this.client.aircraft(icao24);
    if (r.kind === "data") {
      const details = toDetails(r.body);
      this.found.set(icao24, details);
      return { kind: "found", details };
    }
    if (r.kind === "error" && r.code === "not_found")
      return { kind: "unknown" };
    this.results.delete(icao24);
    return {
      kind: "unavailable",
      message: r.kind === "network" ? `Network error: ${r.message}` : r.message,
    };
  }
}
