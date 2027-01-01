// Aircraft details from GET /api/v1/aircraft/{icao24}, kept in memory for a
// few minutes: the route changes when the aircraft flies its next leg.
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

/** How long an answer is served before the address is fetched again. */
export const DETAILS_TTL_MS = 5 * 60 * 1000;
/** The most answers kept; the oldest goes first. */
export const DETAILS_MAX_ENTRIES = 256;

interface Entry {
  /** When the request started, `now()` milliseconds. */
  at: number;
  /** The callsign the request was made for, when the caller gave one. */
  callsign: string | undefined;
  result: Promise<DetailsResult>;
  /** Until the answer: whether each caller still wants it. */
  wanted: (() => boolean)[];
  details?: AircraftDetails;
  answered?: boolean;
  /** The callsign the answer is about; it can differ from the one asked for. */
  answeredCallsign?: string;
}

/**
 * Details lookups. Found aircraft and 404s are kept for `DETAILS_TTL_MS`,
 * at most `DETAILS_MAX_ENTRIES` of them; failures are not kept, so the next
 * request for that address tries again.
 */
export class AircraftDetailsCache {
  /** In request order: the first key is the oldest. */
  private readonly entries = new Map<string, Entry>();
  constructor(
    private readonly client: {
      /** `wanted`: whether any caller still wants the answer. */
      aircraft(
        icao24: string,
        wanted: () => boolean,
      ): ReturnType<ApiClient["aircraft"]>;
    },
    /** Milliseconds; tests move it. */
    private readonly now: () => number = Date.now,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  /**
   * The details of `icao24`. With `callsign`, an answer fetched for another
   * callsign is dropped: the aircraft has started another flight. `wanted`
   * says whether the caller still wants the answer; callers share a request.
   */
  get(
    icao24: string,
    callsign?: string,
    wanted: () => boolean = () => true,
  ): Promise<DetailsResult> {
    const kept = this.entries.get(icao24);
    if (
      kept &&
      this.fresh(kept) &&
      (callsign === undefined ||
        kept.callsign === undefined ||
        kept.callsign === callsign)
    ) {
      if (!kept.answered) kept.wanted.push(wanted);
      return kept.result;
    }
    const entry: Entry = {
      at: this.now(),
      callsign,
      result: undefined!,
      wanted: [wanted],
    };
    entry.result = this.load(icao24, entry);
    // Delete first, so a refetched address becomes the newest key.
    this.entries.delete(icao24);
    this.entries.set(icao24, entry);
    for (const oldest of this.entries.keys()) {
      if (this.entries.size <= DETAILS_MAX_ENTRIES) break;
      this.entries.delete(oldest);
    }
    return entry.result;
  }

  /**
   * Details already found, without a request. The airframe's own fields never
   * go out of date, but the route does: it is null unless the answer is fresh
   * and is itself about `callsign`, the aircraft's callsign now.
   */
  loaded(icao24: string, callsign?: string): AircraftDetails | undefined {
    const kept = this.entries.get(icao24);
    if (!kept?.details) return undefined;
    const sameFlight = !!callsign && kept.answeredCallsign === callsign;
    return sameFlight && this.fresh(kept)
      ? kept.details
      : { ...kept.details, route: null };
  }

  private fresh(entry: Entry): boolean {
    return this.now() - entry.at < DETAILS_TTL_MS;
  }

  private async load(icao24: string, entry: Entry): Promise<DetailsResult> {
    const r = await this.client.aircraft(icao24, () =>
      entry.wanted.some((wanted) => wanted()),
    );
    entry.answered = true;
    entry.wanted = [];
    if (r.kind === "data") {
      entry.details = toDetails(r.body);
      entry.answeredCallsign = r.body.callsign?.trim();
      return { kind: "found", details: entry.details };
    }
    if (r.kind === "error" && r.code === "not_found")
      return { kind: "unknown" };
    // Unless a newer request has replaced this one.
    if (this.entries.get(icao24) === entry) this.entries.delete(icao24);
    return {
      kind: "unavailable",
      message: r.kind === "network" ? `Network error: ${r.message}` : r.message,
    };
  }
}
