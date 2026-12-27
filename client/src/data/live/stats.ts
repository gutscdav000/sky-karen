// Global statistics from GET /api/v1/stats (F-24), in the client's units. The
// server computes them once per global snapshot; asking costs no credits.
import type { ApiClient } from "../../api/client.ts";
import type { StatsResponse } from "../../api/types.ts";
import type { Category } from "../../domain/category.ts";
import { FEET_PER_METRE, KNOTS_PER_MPS } from "../../domain/earth.ts";
import type {
  GlobalStats,
  ListedAircraft,
  StatsResult,
} from "../../domain/stats.ts";

function listed(a: StatsResponse["highest"][number]): ListedAircraft {
  const out: ListedAircraft = { icao24: a.icao24, lat: a.lat, lon: a.lon };
  if (a.callsign) out.callsign = a.callsign;
  if (a.type) out.type = a.type;
  if (a.alt !== null) out.altitude = Math.round(a.alt * FEET_PER_METRE);
  if (a.gs !== null) out.speed = a.gs * KNOTS_PER_MPS;
  if (a.squawk) out.squawk = a.squawk;
  return out;
}

/** Provider-neutral statistics of a contract body. */
export function toStats(body: StatsResponse, receivedS = 0): GlobalStats {
  const { aircraft, operators, emergencies } = body;
  return {
    snapshotTime: body.snapshot_time,
    ageS: Math.max(0, body.server_time - body.snapshot_time),
    receivedS,
    status: body.status,
    attribution: body.attribution,
    aircraft: {
      total: aircraft.total,
      airborne: aircraft.airborne,
      onGround: aircraft.on_ground,
      groundUnknown: aircraft.ground_unknown,
      stale: aircraft.stale,
      withoutPosition: aircraft.without_position,
    },
    categories: body.categories as { id: Category; count: number }[],
    operators: {
      ...operators,
      top: operators.top.map(({ name, ...o }) => (name ? { ...o, name } : o)),
    },
    types: body.types,
    altitude: body.altitude,
    speed: body.speed,
    countries: body.countries,
    highest: body.highest.map(listed),
    fastest: body.fastest.map(listed),
    emergencies: { ...emergencies, aircraft: emergencies.aircraft.map(listed) },
  };
}

/** Loads the statistics; an unchanged snapshot is not sent again. */
export class StatsLoader {
  private last: { etag: string | null; stats: GlobalStats } | undefined;
  constructor(
    private readonly api: Pick<ApiClient, "stats">,
    /** Client wall clock, seconds. */
    private readonly now: () => number,
  ) {}

  async load(): Promise<StatsResult> {
    const result = await this.api.stats(this.last?.etag ?? undefined);
    if (result.kind === "data")
      this.last = {
        etag: result.etag,
        stats: toStats(result.body, this.now()),
      };
    else if (result.kind !== "not-modified") return { kind: "unavailable" };
    return this.last
      ? { kind: "found", stats: this.last.stats }
      : { kind: "unavailable" };
  }
}
